// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DesktopBarSlot } from "@/app/desktop-frame";
import { setCleanupScope } from "@/features/rooms/safe-cleanup-lingerx/cleanup-session";
import { clearToasts, getToastsSnapshot } from "@/components/ui/toast-store";
import {
  roomRoutinesQueryKey,
  tenantRoutinesQueryKey,
} from "@/features/rooms/room-queries";
import { submitWhenReady } from "@/features/rooms/task-sidebar/routine-preflight-test-runtime";
import * as teachTask from "@/features/teach-task/entry";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubRoomListItem,
  TeamHubRoutine,
  TeamHubScheduledRoutine,
} from "@/features/teamhub/teamhub-types";
import { setLanguage } from "@/i18n/language";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";

import { RoutinesPage } from "./routines-page";

const TENANT_ID = "tenant-1";
const HOUR_MS = 60 * 60 * 1000;

function futureIso(offsetMs: number): string {
  return new Date(Date.now() + offsetMs).toISOString();
}

function quotaWait(
  id: string,
  key: string,
  title: string,
): TeamHubScheduledRoutine {
  return {
    id,
    room_id: "room-ops",
    created_by_actor_id: "actor-human",
    revision: 1,
    created_at: "2026-12-10T00:00:00Z",
    updated_at: "2026-12-10T00:00:00Z",
    enabled: false,
    name: `Resume after quota reset: ${title}`,
    instruction: `Resume Task ${key} automatically once subscription quota resets (scheduled).`,
    cadence: {
      kind: "once_wait",
      wait_event_source: "quota_reset",
      wait_event_key: key,
      timezone: "UTC",
      run_at: futureIso(12 * HOUR_MS),
    },
  };
}

function sampleRooms(): TeamHubRoomListItem[] {
  return [
    {
      id: "room-dm",
      tenant_id: TENANT_ID,
      name: "Direct",
      description: "",
      kind: "direct",
      direct_peer: {
        id: "actor-anotherme",
        tenant_id: TENANT_ID,
        kind: "agent",
        display_name: "Another Me",
      },
      direct_peer_active: true,
      created_by: {
        id: "actor-human",
        tenant_id: TENANT_ID,
        kind: "human",
        display_name: "Alice",
      },
      latest_room_seq: 1,
      read_through_room_seq: 1,
      unread_mention_count: 0,
      unread_message_count: 0,
      created_at: "2026-12-01T00:00:00Z",
      updated_at: "2026-12-01T00:00:00Z",
    },
    {
      id: "room-ops",
      tenant_id: TENANT_ID,
      name: "Release Ops",
      description: "Deployment coordination",
      kind: "room",
      created_by: {
        id: "actor-human",
        tenant_id: TENANT_ID,
        kind: "human",
        display_name: "Alice",
      },
      latest_room_seq: 1,
      read_through_room_seq: 1,
      unread_mention_count: 0,
      unread_message_count: 0,
      created_at: "2026-12-01T00:00:00Z",
      updated_at: "2026-12-01T00:00:00Z",
    },
    {
      id: "room-archived",
      tenant_id: TENANT_ID,
      name: "Legacy Migration",
      description: "",
      kind: "room",
      archived_at: "2026-12-10T00:00:00Z",
      created_by: {
        id: "actor-human",
        tenant_id: TENANT_ID,
        kind: "human",
        display_name: "Alice",
      },
      latest_room_seq: 1,
      read_through_room_seq: 1,
      unread_mention_count: 0,
      unread_message_count: 0,
      created_at: "2026-12-01T00:00:00Z",
      updated_at: "2026-12-01T00:00:00Z",
    },
  ];
}

function sampleRoutines(): TeamHubRoutine[] {
  return [
    {
      id: "routine-daily",
      room_id: "room-dm",
      created_by_actor_id: "actor-human",
      mention_actor_id: "actor-anotherme",
      name: "Morning Briefing",
      instruction: "Summarize calendar and urgent messages",
      cadence: { kind: "daily", timezone: "UTC", hour: 9, minute: 0 },
      model_override: "claude-sonnet",
      precheck_command: "test -s inbox.json",
      last_fire_status: "fired",
      last_fire_at: "2026-12-13T09:00:00Z",
      enabled: true,
      next_run_at: futureIso(12 * HOUR_MS),
      revision: 3,
      created_at: "2026-12-05T00:00:00Z",
      updated_at: "2026-12-13T09:00:00Z",
    },
    {
      id: "routine-pr",
      room_id: "room-ops",
      created_by_actor_id: "actor-anotherme",
      mention_actor_id: "actor-anotherme",
      name: "PR #928 CI Watch",
      instruction: "Check failing jobs and push a fix if needed",
      cadence: {
        kind: "once_wait",
        timezone: "UTC",
        wait_event_source: "github",
        wait_event_key: "oldwinter/linger#928",
        run_at: futureIso(24 * HOUR_MS),
      },
      watch_pr: {
        pr_subject: "oldwinter/linger#928",
        attempt: 1,
        max_attempts: 2,
        awaiting_push: false,
      },
      enabled: true,
      next_run_at: futureIso(24 * HOUR_MS),
      revision: 1,
      created_at: "2026-12-12T00:00:00Z",
      updated_at: "2026-12-12T00:00:00Z",
    },
    {
      id: "routine-listener",
      room_id: "room-dm",
      created_by_actor_id: "actor-anotherme",
      mention_actor_id: "actor-anotherme",
      name: "Gmail triage",
      instruction: "Watch new emails",
      listener: { app: "gmail" },
      enabled: true,
      revision: 1,
      created_at: "2026-12-02T00:00:00Z",
      updated_at: "2026-12-02T00:00:00Z",
    },
    {
      id: "routine-archived",
      room_id: "room-archived",
      created_by_actor_id: "actor-human",
      name: "Old Migration Check",
      instruction: "Check migration status",
      cadence: { kind: "every_n_hours", timezone: "UTC", interval_hours: 4 },
      enabled: false,
      revision: 2,
      created_at: "2026-12-01T00:00:00Z",
      updated_at: "2026-12-01T00:00:00Z",
    },
  ];
}

function renderRoutinesPage({
  agents,
  desktopBarSlot = null,
  failList = false,
  onDeleteRequest,
  onPatchRequest,
  onRunRequest,
  rooms = sampleRooms(),
  routines = sampleRoutines(),
}: {
  agents?: unknown[];
  desktopBarSlot?: HTMLElement | null;
  failList?: boolean;
  onDeleteRequest?: (
    routineId: string,
    expectedRevision: string,
    defaultResponse: () => Response,
  ) => Response | Promise<Response>;
  onPatchRequest?: (
    routineId: string,
    body: unknown,
    defaultResponse: () => TeamHubRoutine,
  ) => TeamHubRoutine | Response | Promise<TeamHubRoutine | Response>;
  onRunRequest?: (
    routineId: string,
    defaultResponse: () => TeamHubRoutine,
  ) => TeamHubRoutine | Response | Promise<TeamHubRoutine | Response>;
  rooms?: TeamHubRoomListItem[];
  routines?: TeamHubRoutine[];
} = {}) {
  const runtime = createTestTeamHubRuntime();
  let currentRoutines = [...routines];
  const patchCalls: Array<{ body: unknown; routineId: string }> = [];
  const runCalls: string[] = [];
  const deleteCalls: Array<{ expectedRevision: string; routineId: string }> =
    [];
  const createCalls: Array<{ body: unknown; roomId: string }> = [];

  runtime.server.on("GET", "/v0/tenants/{tenantId}/routines", () => {
    if (failList) {
      return teamHubErrorResponse(500, "INTERNAL", "Routines unavailable");
    }
    return { items: currentRoutines, page: { has_more: false } };
  });
  runtime.server.on("GET", "/v0/tenants/{tenantId}/rooms", () => ({
    items: rooms,
    page: { has_more: false },
  }));
  runtime.server.on("GET", "/v0/tenants/{tenantId}/agents", () => ({
    items: agents ?? [
      {
        actor: {
          id: "actor-anotherme",
          tenant_id: TENANT_ID,
          kind: "agent",
          display_name: "Another Me",
        },
        agent_management_id: "mgmt-1",
        created_by: { id: "actor-human", tenant_id: TENANT_ID },
        runtime: { placement: { type: "local", computer_id: "ops-mac" } },
        status: "active",
      },
    ],
    page: { has_more: false },
  }));
  runtime.server.on("GET", "/v0/tenants/{tenantId}/local-computers", () => ({
    items: [
      {
        computer_id: "ops-mac",
        display_name: "Ops Mac",
        status: "online",
        upgrade_required: false,
      },
    ],
  }));
  runtime.server.on("GET", "/v0/external-connections", () => ({
    connections: [{ id: "github", provider: "github", status: "active" }],
  }));
  runtime.server.on("GET", "/v0/rooms/{roomId}/members", ({ params }) => ({
    items:
      params.roomId === "room-dm"
        ? [
            {
              actor: {
                id: "actor-anotherme",
                tenant_id: TENANT_ID,
                kind: "agent",
                display_name: "Another Me",
              },
              role: "member",
            },
          ]
        : [
            {
              actor: {
                id: "actor-anotherme",
                tenant_id: TENANT_ID,
                kind: "agent",
                display_name: "Another Me",
              },
              role: "member",
            },
          ],
    page: { has_more: false },
  }));
  runtime.server.on("PATCH", "/v0/routines/{routineId}", ({ body, params }) => {
    patchCalls.push({ body, routineId: params.routineId! });
    const applyPatch = () => {
      const patch = body as { enabled?: boolean; name?: string };
      let updated: TeamHubRoutine | undefined;
      currentRoutines = currentRoutines.map((item) => {
        if (item.id !== params.routineId) return item;
        updated = {
          ...item,
          enabled: patch.enabled ?? item.enabled,
          name: patch.name ?? item.name,
          revision: item.revision + 1,
        };
        return updated;
      });
      return updated!;
    };
    return onPatchRequest
      ? onPatchRequest(params.routineId!, body, applyPatch)
      : applyPatch();
  });
  runtime.server.on("POST", "/v0/routines/{routineId}/run", ({ params }) => {
    runCalls.push(params.routineId!);
    const applyRun = () => {
      const target = currentRoutines.find(
        (item) => item.id === params.routineId,
      )!;
      return {
        ...target,
        last_fire_status: "fired" as const,
        last_fire_at: "2026-12-13T10:05:00Z",
      };
    };
    return onRunRequest
      ? onRunRequest(params.routineId!, applyRun)
      : applyRun();
  });
  runtime.server.on(
    "DELETE",
    "/v0/routines/{routineId}",
    ({ params, query }) => {
      const expectedRevision = query.get("expected_revision") ?? "";
      deleteCalls.push({
        expectedRevision,
        routineId: params.routineId!,
      });
      const applyDelete = () => {
        currentRoutines = currentRoutines.filter(
          (item) => item.id !== params.routineId,
        );
        return new Response(null, { status: 204 });
      };
      return onDeleteRequest
        ? onDeleteRequest(params.routineId!, expectedRevision, applyDelete)
        : applyDelete();
    },
  );
  runtime.server.on(
    "POST",
    "/v0/rooms/{roomId}/routines",
    ({ body, params }) => {
      createCalls.push({ body, roomId: params.roomId! });
      const req = body as {
        cadence: TeamHubRoutine["cadence"];
        instruction: string;
        mention_actor_id?: string;
        name: string;
      };
      const created: TeamHubRoutine = {
        id: "routine-created",
        room_id: params.roomId!,
        created_by_actor_id: "actor-human",
        mention_actor_id: req.mention_actor_id,
        name: req.name,
        instruction: req.instruction,
        cadence: req.cadence,
        enabled: true,
        next_run_at: futureIso(12 * HOUR_MS),
        revision: 1,
        created_at: "2026-12-13T10:10:00Z",
        updated_at: "2026-12-13T10:10:00Z",
      };
      currentRoutines = [created, ...currentRoutines];
      return new Response(JSON.stringify(created), {
        headers: { "content-type": "application/json" },
        status: 201,
      });
    },
  );

  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries");

  const view = render(
    <QueryClientProvider client={queryClient}>
      <TeamHubRuntimeProvider runtime={runtime}>
        <DesktopBarSlot value={desktopBarSlot}>
          <MemoryRouter initialEntries={[`/t/${TENANT_ID}/automations`]}>
            <Routes>
              <Route
                element={<RoutinesPage />}
                path="/t/:tenantId/automations"
              />
              <Route
                element={
                  <div data-testid="room-chat-destination">Room Chat</div>
                }
                path="/t/:tenantId/rooms/:roomId/chat"
              />
            </Routes>
          </MemoryRouter>
        </DesktopBarSlot>
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );

  return {
    ...view,
    createCalls,
    deleteCalls,
    invalidateSpy,
    patchCalls,
    queryClient,
    runCalls,
  };
}

beforeEach(() => {
  clearToasts();
});

afterEach(() => {
  clearToasts();
});

describe("RoutinesPage", () => {
  it("keeps indistinguishable rows stable across reversed input without promoting credentials or raw IDs to controls", async () => {
    const daily = sampleRoutines()[0]!;
    const rows = ["second", "first"].map((id) => ({
      ...daily,
      id,
      room_id: "private-room-id",
      mention_actor_id: undefined,
      name: id === "first" ? "token=private_sample_value" : id,
      instruction: "Private input",
    }));
    for (const routines of [rows, [...rows].reverse()]) {
      const { unmount, runCalls } = renderRoutinesPage({ routines });
      const run = await screen.findByRole("button", {
        name: "Run now Untitled automation (2)",
      });
      fireEvent.click(run);
      await waitFor(() => expect(runCalls).toEqual(["second"]));
      expect(
        screen.getByRole("button", { name: "History Untitled automation (1)" }),
      ).toBeVisible();
      unmount();
    }
  });

  it.each(["en", "zh-CN"] as const)(
    "keeps action targets stable across grouping, status filters and search (%s)",
    async (language) => {
      await setLanguage(language);
      const zh = language === "zh-CN";
      const daily = sampleRoutines()[0]!;
      const { runCalls, patchCalls, deleteCalls } = renderRoutinesPage({
        routines: [
          daily,
          {
            ...daily,
            id: "second",
            room_id: "room-ops",
            mention_actor_id: undefined,
            enabled: false,
          },
          {
            ...daily,
            id: "hidden",
            room_id: "missing",
            name: "",
            instruction: "Private input",
          },
        ],
      });
      const target = "Morning Briefing · Release Ops";
      const run = zh ? "\u7acb\u5373\u8fd0\u884c" : "Run now";
      const enable = zh
        ? "\u542f\u7528\u81ea\u52a8\u5316"
        : "Enable automation";
      const remove = zh
        ? "\u5220\u9664\u81ea\u52a8\u5316"
        : "Delete automation";
      const confirm = zh
        ? "\u786e\u8ba4\u5220\u9664\u81ea\u52a8\u5316"
        : "Confirm delete automation";
      const untitled = zh
        ? "\u672a\u547d\u540d\u81ea\u52a8\u5316"
        : "Untitled automation";
      const button = (name: string) => screen.getByRole("button", { name });
      await screen.findByTestId("global-routine-row-second");
      expect(button(`${run} Morning Briefing · Another Me`)).toBeVisible();
      expect(button(`${run} ${target}`)).toBeVisible();
      expect(button(`${run} ${untitled}`)).toBeVisible();
      fireEvent.click(screen.getByTestId("routines-view-upcoming"));
      fireEvent.click(screen.getByTestId("routines-filter-paused"));
      fireEvent.change(screen.getByTestId("routines-search-input"), {
        target: { value: "Release Ops" },
      });
      fireEvent.click(button(`${run} ${target}`));
      await waitFor(() => expect(runCalls).toEqual(["second"]));
      const toggle = screen.getByRole("switch", {
        name: `${enable} ${target}`,
        checked: false,
      });
      fireEvent.click(toggle);
      await waitFor(() =>
        expect(patchCalls).toMatchObject([
          { routineId: "second", body: { enabled: true } },
        ]),
      );
      fireEvent.click(screen.getByTestId("routines-filter-active"));
      fireEvent.click(
        await screen.findByRole("button", { name: `${remove} ${target}` }),
      );
      expect(deleteCalls).toHaveLength(0);
      fireEvent.click(screen.getByRole("radio", { checked: false }));
      fireEvent.click(button(`${confirm} ${target}`));
      await waitFor(() =>
        expect(deleteCalls).toMatchObject([{ routineId: "second" }]),
      );
    },
  );

  it("renders grouped routines with model/precheck/PR-watch/archived metadata and switches to Next run view", async () => {
    renderRoutinesPage();

    expect(await screen.findByText("Morning Briefing")).toBeVisible();
    expect(screen.getByTestId("routines-grouped-view")).toBeVisible();
    expect(screen.getByText("claude-sonnet")).toBeVisible();
    expect(screen.getByText("Precheck")).toBeVisible();
    expect(screen.getByText("PR watch")).toBeVisible();
    expect(screen.getByText("Listener")).toBeVisible();

    // Archived room routine stays read-only with disabled switch and no edit/run/delete.
    const archivedRow = screen.getByTestId(
      "global-routine-row-routine-archived",
    );
    expect(within(archivedRow).getByText("Archived · Read-only")).toBeVisible();
    expect(within(archivedRow).getByRole("switch")).toBeDisabled();
    expect(
      within(archivedRow).queryByRole("button", { name: /^Run now/ }),
    ).toBeNull();
    expect(
      within(archivedRow).queryByRole("button", { name: /^Edit automation/ }),
    ).toBeNull();
    expect(
      within(archivedRow).queryByRole("button", { name: /^Delete automation/ }),
    ).toBeNull();

    // Switch to chronological Next run view and verify Bot/Room link navigates to room chat.
    fireEvent.click(screen.getByTestId("routines-view-upcoming"));
    expect(screen.getByTestId("routines-upcoming-view")).toBeVisible();
    const dailyRow = screen.getByTestId("global-routine-row-routine-daily");
    const openRoomLink = within(dailyRow).getByRole("link", {
      name: "Open Another Me",
    });
    expect(openRoomLink).toHaveAttribute(
      "href",
      `/t/${TENANT_ID}/rooms/room-dm/chat`,
    );
  });

  it.each(["en", "zh-CN"] as const)(
    "keeps quota waits distinct and searchable with full diagnostics on demand (%s)",
    async (language) => {
      await setLanguage(language);
      const key = "workitem_0123456789abcdef1234567890ab34cd";
      const otherKey = "workitem_0123456789abcdefabcdef012345a89f";
      const paused = quotaWait("paused", key, "Review inventory");
      const done = quotaWait("done", otherKey, "Review inventory");
      done.last_fire_status = "event_triggered";
      renderRoutinesPage({ routines: [paused, done] });
      const row = await screen.findByTestId("global-routine-row-paused");
      const toggle = within(row).getByRole("button", {
        name: "Review inventory #ab34cd",
      });
      expect(
        screen.getByRole("button", { name: "Review inventory #45a89f" }),
      ).toBeVisible();
      expect(row).not.toHaveTextContent(key);
      expect(row).not.toHaveTextContent("Resume Task");
      expect(row).toHaveTextContent(
        language === "en"
          ? "Automatic resume on quota reset"
          : "\u914d\u989d\u91cd\u7f6e\u540e\u81ea\u52a8\u6062\u590d",
      );
      expect(row).toHaveTextContent(
        language === "en" ? "deadline" : "\u622a\u6b62",
      );
      toggle.focus();
      fireEvent.click(toggle);
      expect(toggle).toHaveFocus();
      expect(toggle).toHaveAttribute("aria-expanded", "true");
      const details = document.getElementById(
        toggle.getAttribute("aria-controls")!,
      )!;
      expect(within(details).getByText(key)).toBeVisible();
      expect(within(details).getByText(paused.name)).toBeVisible();
      expect(within(details).getByText(paused.instruction)).toBeVisible();
      fireEvent.click(toggle);
      expect(toggle).toHaveAttribute("aria-expanded", "false");
      expect(row).not.toHaveTextContent(key);

      fireEvent.click(screen.getByTestId("routines-filter-done"));
      expect(screen.queryByTestId("global-routine-row-paused")).toBeNull();
      expect(
        screen.getByTestId("global-routine-row-done"),
      ).not.toHaveTextContent(otherKey);
      fireEvent.click(screen.getByTestId("routines-filter-event_wait"));
      const search = screen.getByTestId("routines-search-input");
      fireEvent.change(search, { target: { value: key } });
      expect(screen.getByTestId("global-routine-row-paused")).toBeVisible();
      expect(screen.queryByTestId("global-routine-row-done")).toBeNull();
      fireEvent.change(search, { target: { value: "Review inventory" } });
      expect(screen.getByTestId("global-routine-row-done")).toBeVisible();
      fireEvent.change(search, { target: { value: "" } });
      expect(
        screen.getAllByRole("button", { name: /Review inventory #/ }),
      ).toHaveLength(2);
    },
  );

  it("distinguishes quota waits even when task names and short IDs collide across filters", async () => {
    const a = quotaWait(
      "a",
      "workitem_0123456789abcdef1234567890ab34cd",
      "Inventory",
    );
    const b = quotaWait(
      "b",
      "workitem_0123456789abcdef0000000000ab34cd",
      "Inventory",
    );
    b.enabled = true;
    renderRoutinesPage({ routines: [a, b] });
    const first = await screen.findByTestId("global-routine-row-a");
    const second = screen.getByTestId("global-routine-row-b");
    const title = (row: HTMLElement) =>
      within(row).getByRole("button", { name: /^Inventory #/ }).textContent;
    expect(title(first)).toBe("Inventory #ab34cd");
    const activeName = "Inventory #ab34cd-2";
    expect(title(second)).toBe(activeName);
    const search = screen.getByTestId("routines-search-input");
    fireEvent.change(search, { target: { value: "#ab34cd" } });
    expect(first).toBeVisible();
    expect(screen.queryByTestId("global-routine-row-b")).toBeNull();
    for (const value of ["#ab34cd-2", "ab34cd-2"]) {
      fireEvent.change(search, { target: { value } });
      expect(screen.queryByTestId("global-routine-row-a")).toBeNull();
      expect(title(screen.getByTestId("global-routine-row-b"))).toBe(
        activeName,
      );
    }
    fireEvent.click(screen.getByTestId("routines-filter-active"));
    fireEvent.change(search, { target: { value: "" } });
    expect(screen.queryByTestId("global-routine-row-a")).toBeNull();
    expect(title(screen.getByTestId("global-routine-row-b"))).toBe(activeName);
  });

  it("handles ID-only names, missing fields and legacy quota waits without inferring waits from prose", async () => {
    const key = "workitem_0123456789abcdef1234567890ab34cd";
    const unnamed = quotaWait("unnamed", key, key);
    const legacy = quotaWait("legacy", "task_123", "Weekly checks");
    legacy.name = "Weekly checks";
    legacy.instruction =
      "Resume Task task_123 automatically once subscription quota resets.";
    const missing = quotaWait("missing", key, "");
    missing.name = "";
    missing.cadence = {
      kind: "once_wait",
      timezone: "UTC",
      wait_event_source: "quota_reset",
    };
    const manual = quotaWait("manual", key, "User text");
    manual.cadence.wait_event_source = "webhook";
    const unknown = quotaWait("unknown", key, "New source");
    unknown.cadence.wait_event_source = "future" as never;
    renderRoutinesPage({
      routines: [unnamed, legacy, missing, manual, unknown],
    });
    const fallback = await screen.findByTestId("global-routine-row-unnamed");
    expect(
      within(fallback).getByRole("button", { name: "Untitled task #ab34cd" }),
    ).toBeVisible();
    expect(fallback).not.toHaveTextContent(key);
    const noKey = screen.getByTestId("global-routine-row-missing");
    expect(
      within(noKey).getByRole("button", { name: "Untitled task" }),
    ).toBeVisible();
    expect(noKey).not.toHaveTextContent(/deadline|workitem_|Resume Task/);
    const old = screen.getByTestId("global-routine-row-legacy");
    expect(
      within(old).getByRole("button", { name: "Weekly checks #123" }),
    ).toBeVisible();
    expect(old).not.toHaveTextContent("task_123");
    for (const routine of [manual, unknown]) {
      const row = screen.getByTestId("global-routine-row-" + routine.id);
      expect(
        within(row).getByRole("button", { name: routine.name }),
      ).toBeVisible();
      expect(within(row).getByText(routine.instruction)).toBeVisible();
    }
  });

  it("filters by search and status tabs, and resets cleanly from filtered empty state", async () => {
    renderRoutinesPage();
    await screen.findByText("Morning Briefing");

    fireEvent.click(screen.getByTestId("routines-filter-event_wait"));
    expect(screen.getByText("PR #928 CI Watch")).toBeVisible();
    expect(screen.queryByText("Morning Briefing")).toBeNull();

    fireEvent.change(screen.getByTestId("routines-search-input"), {
      target: { value: "does-not-exist" },
    });
    const emptyFiltered = screen.getByTestId("routines-empty-filtered");
    expect(emptyFiltered).toBeVisible();

    fireEvent.click(
      within(emptyFiltered).getByRole("button", { name: "Clear filters" }),
    );
    expect(screen.getByText("Morning Briefing")).toBeVisible();
    expect(screen.getByText("PR #928 CI Watch")).toBeVisible();
  });

  it("recommends pausing and keeps run history without calling DELETE", async () => {
    const { patchCalls, deleteCalls } = renderRoutinesPage();
    fireEvent.click(
      await screen.findByRole("button", {
        name: "Delete automation Morning Briefing",
      }),
    );
    expect(
      screen.getByRole("radio", { name: /Pause and keep all runs/ }),
    ).toBeChecked();
    fireEvent.click(
      within(screen.getByRole("dialog")).getByRole("button", {
        name: "Pause automation",
      }),
    );
    await waitFor(() =>
      expect(patchCalls).toEqual([
        {
          routineId: "routine-daily",
          body: { enabled: false, expected_revision: 3 },
        },
      ]),
    );
    expect(deleteCalls).toEqual([]);
  });

  it("toggles, runs now, and deletes with confirmation while invalidating tenant and room caches", async () => {
    const { deleteCalls, invalidateSpy, patchCalls, runCalls } =
      renderRoutinesPage();
    const dailyRow = await screen.findByTestId(
      "global-routine-row-routine-daily",
    );

    // Toggle switch off
    fireEvent.click(within(dailyRow).getByRole("switch"));
    await waitFor(() => expect(patchCalls).toHaveLength(1));
    expect(patchCalls[0]).toEqual({
      body: { enabled: false, expected_revision: 3 },
      routineId: "routine-daily",
    });
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: tenantRoutinesQueryKey(TENANT_ID),
    });
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: roomRoutinesQueryKey(TENANT_ID, "room-dm"),
    });

    // Run Now triggers POST /v0/routines/:id/run and shows confirmation toast.
    fireEvent.click(
      within(dailyRow).getByRole("button", {
        name: "Run now Morning Briefing",
      }),
    );
    await waitFor(() => expect(runCalls).toEqual(["routine-daily"]));
    await waitFor(() =>
      expect(
        getToastsSnapshot().some((toast) =>
          toast.message.includes("Morning Briefing"),
        ),
      ).toBe(true),
    );

    // Two-step Delete requires explicit confirmation before firing DELETE.
    fireEvent.click(
      within(dailyRow).getByRole("button", {
        name: "Delete automation Morning Briefing",
      }),
    );
    expect(deleteCalls).toHaveLength(0);
    fireEvent.click(screen.getByRole("radio", { name: /Delete the schedule/ }));
    fireEvent.click(
      screen.getByRole("button", {
        name: "Confirm delete automation Morning Briefing",
      }),
    );
    await waitFor(() => expect(deleteCalls).toHaveLength(1));
    expect(deleteCalls[0]).toEqual({
      expectedRevision: "4",
      routineId: "routine-daily",
    });
    await waitFor(() =>
      expect(screen.queryByText("Morning Briefing")).toBeNull(),
    );
    const toast = getToastsSnapshot().find(
      (item) => item.action?.label === "View saved conversation",
    );
    expect(toast?.durationMs).toBe(8000);
    await act(async () => toast?.action?.onClick());
    expect(await screen.findByTestId("room-chat-destination")).toBeVisible();
  });

  it.each([true, false])(
    "only links to a visible Room in the original Tenant (visible %s)",
    async (visible) => {
      const { queryClient, deleteCalls } = renderRoutinesPage({
        rooms: visible ? sampleRooms() : [],
      });
      fireEvent.click(
        await screen.findByRole("button", {
          name: "Delete automation Morning Briefing",
        }),
      );
      fireEvent.click(
        screen.getByRole("radio", { name: /Delete the schedule/ }),
      );
      fireEvent.click(
        screen.getByRole("button", {
          name: "Confirm delete automation Morning Briefing",
        }),
      );
      await waitFor(() => expect(deleteCalls).toHaveLength(1));
      await waitFor(() =>
        expect(
          getToastsSnapshot().some((toast) =>
            toast.message.includes("Your conversation"),
          ),
        ).toBe(true),
      );
      const toast = getToastsSnapshot().find((item) =>
        item.message.includes("Your conversation"),
      )!;
      if (!visible) {
        expect(toast.action).toBeUndefined();
        return;
      }
      expect(toast.action?.label).toBe("View saved conversation");
      setCleanupScope(queryClient, "other-tenant", "other-account");
      await act(async () => toast.action?.onClick());
      expect(screen.queryByTestId("room-chat-destination")).toBeNull();
    },
  );

  it("edits an existing routine through RoutineDialog and invalidates caches", async () => {
    const { invalidateSpy, patchCalls } = renderRoutinesPage();
    const dailyRow = await screen.findByTestId(
      "global-routine-row-routine-daily",
    );

    fireEvent.click(
      within(dailyRow).getByRole("button", {
        name: "Edit automation Morning Briefing",
      }),
    );
    const editDialog = await screen.findByRole("dialog", {
      name: "Edit automation",
    });
    expect(within(editDialog).getByText("Target: Another Me")).toBeVisible();
    fireEvent.change(within(editDialog).getByLabelText("Name (optional)"), {
      target: { value: "Executive Morning Briefing" },
    });
    await submitWhenReady(
      within(editDialog).getByRole("button", { name: "Save" }),
    );

    await waitFor(() => expect(patchCalls).toHaveLength(1));
    expect((patchCalls[0]!.body as { name?: string }).name).toBe(
      "Executive Morning Briefing",
    );
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: tenantRoutinesQueryKey(TENANT_ID),
    });
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: roomRoutinesQueryKey(TENANT_ID, "room-dm"),
    });
    expect(await screen.findByText("Executive Morning Briefing")).toBeVisible();
  });

  it("creates a new routine by choosing a Bot/Room target and reusing RoutineDialog", async () => {
    const { createCalls, invalidateSpy } = renderRoutinesPage({ routines: [] });
    expect(await screen.findByTestId("routines-empty-state")).toBeVisible();

    fireEvent.click(screen.getByTestId("global-new-routine-button"));
    const targetDialog = await screen.findByRole("dialog", {
      name: "Choose Agent or Room",
    });
    fireEvent.click(
      within(targetDialog).getByTestId("routine-target-room-room-dm"),
    );

    const createDialog = await screen.findByRole("dialog", {
      name: "New automation",
    });
    expect(within(createDialog).getByText("Target: Another Me")).toBeVisible();
    fireEvent.change(within(createDialog).getByLabelText("Instruction"), {
      target: { value: "Review open PRs every morning" },
    });
    await submitWhenReady(
      within(createDialog).getByRole("button", { name: "Create" }),
    );

    await waitFor(() => expect(createCalls).toHaveLength(1));
    expect(createCalls[0]!.roomId).toBe("room-dm");
    expect(
      (createCalls[0]!.body as { mention_actor_id?: string }).mention_actor_id,
    ).toBe("actor-anotherme");
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: tenantRoutinesQueryKey(TENANT_ID),
    });
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: roomRoutinesQueryKey(TENANT_ID, "room-dm"),
    });
    expect(
      await screen.findByText("Review open PRs every morning"),
    ).toBeVisible();
  });

  it("renders error state with working retry button when loading fails", async () => {
    renderRoutinesPage({ failList: true });
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Routines unavailable",
    );
    expect(screen.getByRole("button", { name: "Retry" })).toBeVisible();
  });

  it("survives Go JSON null fields (cadence, name, instruction, room.name, agent.actor) without crashing", async () => {
    const roomsWithNullName: TeamHubRoomListItem[] = [
      {
        ...sampleRooms()[1]!,
        id: "room-null-name",
        name: null as unknown as string,
      },
    ];
    const chaoticRoutines: TeamHubRoutine[] = [
      {
        id: "rt-null-cadence",
        room_id: "room-null-name",
        created_by_actor_id: "actor-human",
        name: "Null Cadence Record",
        instruction: "Has null cadence",
        cadence: null as unknown as TeamHubRoutine["cadence"],
        enabled: true,
        revision: 1,
        created_at: "2026-12-10T00:00:00Z",
        updated_at: "2026-12-10T00:00:00Z",
      },
      {
        id: "rt-null-name",
        room_id: "room-null-name",
        created_by_actor_id: "actor-human",
        name: null as unknown as string,
        instruction: "Fallback title from instruction",
        cadence: { kind: "daily", timezone: "UTC", hour: 8, minute: 30 },
        enabled: true,
        revision: 1,
        created_at: "2026-12-10T00:00:00Z",
        updated_at: "2026-12-10T00:00:00Z",
      },
      {
        id: "rt-null-both",
        room_id: "room-null-name",
        created_by_actor_id: "actor-human",
        name: null as unknown as string,
        instruction: null as unknown as string,
        cadence: { kind: "daily", timezone: "UTC", hour: 9, minute: 0 },
        enabled: false,
        revision: 1,
        created_at: "2026-12-10T00:00:00Z",
        updated_at: "2026-12-10T00:00:00Z",
      },
    ];

    renderRoutinesPage({
      agents: [{ actor: null, agent_management_id: "mgmt-null" }],
      rooms: roomsWithNullName,
      routines: chaoticRoutines,
    });

    expect(await screen.findByText("Null Cadence Record")).toBeVisible();
    expect(screen.getByText("Fallback title from instruction")).toBeVisible();
    expect(screen.getByText("Untitled automation")).toBeVisible();
    expect(
      screen.getByRole("heading", { level: 2, name: "room-null-name" }),
    ).toBeVisible();
  });

  it("maintains per-routine concurrency locks so concurrent toggle and Run now actions cannot unlock another in-flight row", async () => {
    const patchResolvers = new Map<string, () => void>();
    const runResolvers = new Map<string, () => void>();

    const { patchCalls, runCalls } = renderRoutinesPage({
      onPatchRequest: (routineId, _body, applyPatch) =>
        new Promise<TeamHubRoutine>((resolve) => {
          patchResolvers.set(routineId, () => resolve(applyPatch()));
        }),
      onRunRequest: (routineId, applyRun) =>
        new Promise<TeamHubRoutine>((resolve) => {
          runResolvers.set(routineId, () => resolve(applyRun()));
        }),
    });

    const dailyRow = await screen.findByTestId(
      "global-routine-row-routine-daily",
    );
    const prRow = screen.getByTestId("global-routine-row-routine-pr");
    const dailySwitch = within(dailyRow).getByRole("switch");
    const prSwitch = within(prRow).getByRole("switch");

    // Start toggling row 1 -> row 1 locks.
    fireEvent.click(dailySwitch);
    await waitFor(() => expect(dailySwitch).toBeDisabled());
    expect(prSwitch).not.toBeDisabled();

    // Start toggling row 2 while row 1 is still in flight -> BOTH stay locked.
    fireEvent.click(prSwitch);
    await waitFor(() => expect(prSwitch).toBeDisabled());
    expect(dailySwitch).toBeDisabled();

    // Clicking row 1 again while in flight cannot fire a duplicate PATCH.
    fireEvent.click(dailySwitch);
    expect(
      patchCalls.filter((call) => call.routineId === "routine-daily"),
    ).toHaveLength(1);

    // Finish row 2 first -> row 2 unlocks while row 1 stays locked.
    patchResolvers.get("routine-pr")?.();
    await waitFor(() => expect(prSwitch).not.toBeDisabled());
    expect(dailySwitch).toBeDisabled();

    // Finish row 1 -> row 1 unlocks.
    patchResolvers.get("routine-daily")?.();
    await waitFor(() => expect(dailySwitch).not.toBeDisabled());

    // Now test concurrent Run now locks across both rows.
    const dailyRunBtn = within(dailyRow).getByRole("button", {
      name: "Run now Morning Briefing",
    });
    const prRunBtn = within(prRow).getByRole("button", {
      name: "Run now PR #928 CI Watch",
    });

    fireEvent.click(dailyRunBtn);
    await waitFor(() => expect(dailyRunBtn).toBeDisabled());
    expect(prRunBtn).not.toBeDisabled();

    fireEvent.click(prRunBtn);
    await waitFor(() => expect(prRunBtn).toBeDisabled());
    expect(dailyRunBtn).toBeDisabled();

    // Clicking row 1 again cannot double-trigger POST /run.
    fireEvent.click(dailyRunBtn);
    expect(runCalls.filter((id) => id === "routine-daily")).toHaveLength(1);

    runResolvers.get("routine-pr")?.();
    await waitFor(() => expect(prRunBtn).not.toBeDisabled());
    expect(dailyRunBtn).toBeDisabled();

    runResolvers.get("routine-daily")?.();
    await waitFor(() => expect(dailyRunBtn).not.toBeDisabled());
  });

  it("shows error toast feedback and releases the per-routine lock when toggle or run fails", async () => {
    renderRoutinesPage({
      onPatchRequest: () =>
        teamHubErrorResponse(409, "CONFLICT", "Revision conflict, retry"),
      onRunRequest: () =>
        teamHubErrorResponse(500, "INTERNAL", "Runner temporarily busy"),
    });

    const dailyRow = await screen.findByTestId(
      "global-routine-row-routine-daily",
    );
    const toggleSwitch = within(dailyRow).getByRole("switch");
    fireEvent.click(toggleSwitch);

    await waitFor(() =>
      expect(
        getToastsSnapshot().some(
          (toast) =>
            toast.tone === "danger" &&
            toast.message.includes("Revision conflict, retry"),
        ),
      ).toBe(true),
    );
    expect(toggleSwitch).not.toBeDisabled();

    const runBtn = within(dailyRow).getByRole("button", {
      name: "Run now Morning Briefing",
    });
    fireEvent.click(runBtn);
    await waitFor(() =>
      expect(
        getToastsSnapshot().some(
          (toast) =>
            toast.tone === "danger" &&
            toast.message.includes("Runner temporarily busy"),
        ),
      ).toBe(true),
    );
    expect(runBtn).not.toBeDisabled();
  });

  it("renders safe enum fallbacks and overflow-safe mobile truncation classes for ultra-long room names", async () => {
    const ultraLongRoomName =
      "UltraLongWorkspaceRoomNameWithoutSpacesForNarrowMobileViewportTesting1234567890ABCDEFGHIJKLMNOPQRSTUVWXYZ";
    const rooms: TeamHubRoomListItem[] = [
      {
        ...sampleRooms()[1]!,
        id: "room-long",
        name: ultraLongRoomName,
      },
    ];
    const routines: TeamHubRoutine[] = [
      {
        id: "rt-unknown-enums",
        room_id: "room-long",
        created_by_actor_id: "actor-human",
        mention_actor_id: "actor-anotherme",
        name: "Future Enum Check",
        instruction: "Inspect unknown enums cleanly",
        cadence: {
          kind: "future_cadence_v99",
          timezone: "UTC",
        } as unknown as TeamHubRoutine["cadence"],
        last_fire_status:
          "unknown_fire_status_v99" as unknown as TeamHubRoutine["last_fire_status"],
        last_fire_at: "2026-12-13T09:00:00Z",
        watch_pr: {
          pr_subject: "oldwinter/linger#998",
          attempt: 1,
          max_attempts: 3,
          awaiting_push: false,
          paused_reason: "unknown_pause_v99" as unknown as NonNullable<
            TeamHubRoutine["watch_pr"]
          >["paused_reason"],
        },
        enabled: true,
        revision: 1,
        created_at: "2026-12-10T00:00:00Z",
        updated_at: "2026-12-10T00:00:00Z",
      },
    ];

    renderRoutinesPage({ rooms, routines });
    const row = await screen.findByTestId(
      "global-routine-row-rt-unknown-enums",
    );

    expect(within(row).getByText("Custom schedule")).toBeVisible();
    expect(within(row).queryByText(/Weekly/i)).toBeNull();
    expect(within(row).getByText("Unknown status")).toBeVisible();
    expect(within(row).queryByText("unknown_fire_status_v99")).toBeNull();
    expect(within(row).getByText("(Paused)")).toBeVisible();
    expect(within(row).queryByText("()")).toBeNull();

    // Expand details and verify the Open <room> link constrains width and truncates cleanly.
    fireEvent.click(
      within(row).getByRole("button", {
        name: "Show details Future Enum Check",
      }),
    );
    const openLink = within(row).getByRole("link", {
      name: `Open ${ultraLongRoomName}`,
    });
    expect(openLink.className).toContain("max-w-full");
    expect(openLink.className).toContain("min-w-0");
    const linkLabel = within(openLink).getByText(`Open ${ultraLongRoomName}`);
    expect(linkLabel.className).toContain("truncate");
  });

  it("wraps all three header actions and keeps Look Around keyboard accessible in the narrow grid", async () => {
    vi.spyOn(teachTask, "useOptionalTeachTask").mockReturnValue({
      isOpen: false,
      openStudio: vi.fn(),
      closeStudio: vi.fn(),
    });
    renderRoutinesPage();
    await screen.findByText("Morning Briefing");

    const group = screen.getByTestId("routines-group-room-ops");
    const title = within(group).getByRole("heading", { name: "Release Ops" });
    const identity = title.parentElement!.parentElement!;
    expect(identity).not.toHaveClass("flex-1");
    expect(identity.parentElement).toHaveClass("flex-wrap");
    expect(within(group).getByText("Add automation")).toBeVisible();
    expect(within(group).getByText("Open chat")).toBeVisible();

    const header = within(screen.getByTestId("routines-page-header"));
    const actions = header.getByTestId(
      "global-new-routine-button",
    ).parentElement;
    expect(actions).toContainElement(
      header.getByTestId("teach-task-automations-entry"),
    );
    expect(actions).toContainElement(
      header.getByRole("button", { name: "Refresh automations" }),
    );
    expect.soft(actions).toHaveClass("flex-wrap");
    expect.soft(actions).not.toHaveClass("shrink-0");

    const tabs = within(screen.getByTestId("automations-section-tabs"));
    expect.soft(tabs.getByRole("tablist")).toHaveClass("grid", "grid-cols-2");
    const first = tabs.getByRole("tab", { name: "Automations" });
    const last = tabs.getByRole("tab", { name: "Look Around" });
    first.focus();
    fireEvent.keyDown(first, { key: "End" });
    expect(last).toHaveFocus();
    expect(last).toHaveAttribute("aria-selected", "true");
    fireEvent.keyDown(last, { key: "Home" });
    expect(first).toHaveFocus();
    expect(first).toHaveAttribute("aria-selected", "true");
  });

  it("keeps the multi-row page header inside main content rather than portaling into Electron's 44px DesktopBarSlot", async () => {
    const desktopBarSlot = document.createElement("div");
    desktopBarSlot.className = "desktop-frame-bar-slot";
    document.body.appendChild(desktopBarSlot);

    try {
      renderRoutinesPage({ desktopBarSlot });
      expect(await screen.findByText("Morning Briefing")).toBeVisible();

      // Nothing from RoutinesPage should be jammed into the 44px Electron titlebar slot.
      expect(desktopBarSlot.childElementCount).toBe(0);

      const page = screen.getByTestId("global-routines-page");
      const header = within(page).getByTestId("routines-page-header");
      expect(
        within(header).getByRole("heading", { level: 1, name: "Automations" }),
      ).toBeVisible();
      expect(
        within(header).getByTestId("routines-summary-stats"),
      ).toBeVisible();
      expect(
        within(header).getByTestId("global-new-routine-button"),
      ).toBeVisible();
      expect(
        within(header).getByText(
          "Scheduled tasks, event watches, and app listeners across all Agents and Rooms.",
        ),
      ).toBeVisible();
    } finally {
      desktopBarSlot.remove();
    }
  });

  it("opens the lazy Execution History drawer from a row and supports switching to Inbound Webhooks and Look Around focus tabs", async () => {
    const runtime = createTestTeamHubRuntime();
    const lookAroundPatches: unknown[] = [];

    runtime.server
      .on("GET", "/v0/me", () => ({
        account: {
          email: "alice@example.test",
          id: "acct-alice",
        },
        actors: [
          {
            display_name: "Alice",
            id: "actor-human",
            kind: "human",
            tenant_id: TENANT_ID,
          },
        ],
      }))
      .on("GET", "/v0/tenants/{tenantId}/routines", () => ({
        items: sampleRoutines(),
        page: { has_more: false },
      }))
      .on("GET", "/v0/tenants/{tenantId}/rooms", () => ({
        items: sampleRooms(),
        page: { has_more: false },
      }))
      .on("GET", "/v0/tenants/{tenantId}/agents", () => ({
        items: [
          {
            actor: {
              id: "actor-anotherme",
              tenant_id: TENANT_ID,
              kind: "agent",
              display_name: "Another Me",
            },
            agent_management_id: "mgmt-1",
            created_by: {
              id: "actor-human",
              tenant_id: TENANT_ID,
              kind: "human",
              display_name: "Alice",
            },
            status: "active",
            tenant_id: TENANT_ID,
          },
        ],
        page: { has_more: false },
      }))
      .on("GET", "/v0/routines/{routineId}/runs", ({ params }) => ({
        items: [
          {
            id: "run-hist-1",
            tenant_id: TENANT_ID,
            routine_id: params.routineId!,
            room_id: "room-dm",
            status: "succeeded",
            trigger_kind: "scheduled",
            started_at: "2026-12-13T09:00:00Z",
            finished_at: "2026-12-13T09:00:12Z",
            created_at: "2026-12-13T09:00:00Z",
            updated_at: "2026-12-13T09:00:12Z",
            summary: "Delivered morning digest",
          },
        ],
        page: { has_more: false },
      }))
      .on("GET", "/v0/tenants/{tenantId}/webhooks", () => ({
        items: [
          {
            id: "wh_1",
            tenant_id: TENANT_ID,
            owner_actor_id: "actor-human",
            created_by_actor_id: "actor-human",
            name: "GitHub CI Hook",
            adapter: "github",
            ingest_path: "/hooks/v1/wh_1",
            enabled: true,
            rate_limit_per_hour: 200,
            secret_epoch: 1,
            filters: {
              contains: "workflow_run",
              where: [
                {
                  op: "eq",
                  path: "headers.x-github-event",
                  value: "workflow_run",
                },
              ],
            },
            created_at: "2026-12-10T00:00:00Z",
            updated_at: "2026-12-10T00:00:00Z",
          },
        ],
      }))
      .on("GET", "/v0/tenants/{tenantId}/agents/{agentId}/look-around", () => ({
        agent_actor_id: "actor-anotherme",
        enabled: true,
        cadence_preset: "weekdays_4h",
        interval_hours: 4,
        weekdays_only: true,
        active_hours_start: 8,
        active_hours_end: 20,
        timezone: "UTC",
        max_duration_sec: 300,
        consecutive_failures: 0,
        focus_prompt: "Watch release blockers",
        scope_repos: [],
        scope_channels: [],
        last_status: "succeeded",
      }))
      .on(
        "PATCH",
        "/v0/tenants/{tenantId}/agents/{agentId}/look-around",
        ({ body }) => {
          lookAroundPatches.push(body);
          const payload = body as { focus_prompt?: string };
          return {
            agent_actor_id: "actor-anotherme",
            enabled: true,
            cadence_preset: "weekdays_4h",
            interval_hours: 4,
            weekdays_only: true,
            active_hours_start: 8,
            active_hours_end: 20,
            timezone: "UTC",
            max_duration_sec: 300,
            consecutive_failures: 0,
            focus_prompt: payload.focus_prompt ?? "",
            scope_repos: [],
            scope_channels: [],
            last_status: "succeeded",
          };
        },
      );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter initialEntries={[`/t/${TENANT_ID}/automations`]}>
            <Routes>
              <Route
                element={<RoutinesPage />}
                path="/t/:tenantId/automations"
              />
            </Routes>
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const dailyRow = await screen.findByTestId(
      "global-routine-row-routine-daily",
    );
    fireEvent.click(
      within(dailyRow).getByRole("button", {
        name: "History Morning Briefing",
      }),
    );

    const historyDialog = await screen.findByRole("dialog", {
      name: "Run history",
    });
    expect(
      await within(historyDialog).findByText("Delivered morning digest"),
    ).toBeVisible();
    fireEvent.click(
      within(historyDialog).getByRole("button", { name: "Close" }),
    );

    // Switch to Inbound Webhooks tab (P2-4: filter values stay redacted on summary cards)
    fireEvent.click(screen.getByRole("tab", { name: "Inbound Webhooks" }));
    expect(await screen.findByText("GitHub CI Hook")).toBeVisible();
    expect(screen.getByTestId("webhook-contains-badge-wh_1")).toHaveTextContent(
      "Text filter active",
    );
    expect(screen.queryByText(/Contains: “workflow_run”/)).toBeNull();

    // Switch to Look Around tab and update focus_prompt
    fireEvent.click(screen.getByRole("tab", { name: "Look Around" }));
    const focusTextarea = await screen.findByTestId(
      "automations-look-around-focus-actor-anotherme",
    );
    expect(focusTextarea).toHaveValue("Watch release blockers");
    fireEvent.change(focusTextarea, {
      target: { value: "Focus on P0 customer regressions" },
    });
    fireEvent.click(
      screen.getByRole("button", { name: "Save focus Another Me" }),
    );
    await waitFor(() =>
      expect(lookAroundPatches).toEqual([
        { focus_prompt: "Focus on P0 customer regressions" },
      ]),
    );
  });

  it("losslessly edits watch-pr routines and enforces orchestration guardrails in Advanced options", async () => {
    const { patchCalls } = renderRoutinesPage();
    const prRow = await screen.findByTestId("global-routine-row-routine-pr");

    fireEvent.click(
      within(prRow).getByRole("button", {
        name: "Edit automation PR #928 CI Watch",
      }),
    );
    const editDialog = await screen.findByRole("dialog", {
      name: "Edit automation",
    });

    // Lossless PR watch prefill
    expect(within(editDialog).getByLabelText("GitHub PR")).toHaveValue(
      "oldwinter/linger#928",
    );

    // Expand Advanced options and switch runs_in_mode to new_thread
    fireEvent.click(within(editDialog).getByTestId("routine-advanced-toggle"));
    const runsInCombo = within(editDialog).getByRole("combobox", {
      name: "Run in",
    });
    const resultsToCombo = within(editDialog).getByRole("combobox", {
      name: "Send results to",
    });

    fireEvent.click(runsInCombo);
    fireEvent.click(await screen.findByRole("option", { name: "New thread" }));
    // Backend constraint: new_thread locks results_to_mode to "thread"
    expect(resultsToCombo).toHaveTextContent("Thread");
    expect(resultsToCombo).toBeDisabled();

    // Set reasoning effort and missed-run grace minutes
    fireEvent.click(
      within(editDialog).getByRole("combobox", { name: "Thinking effort" }),
    );
    fireEvent.click(await screen.findByRole("option", { name: "High" }));
    fireEvent.change(
      within(editDialog).getByLabelText("Missed-run grace (minutes)"),
      { target: { value: "45" } },
    );

    await submitWhenReady(
      within(editDialog).getByRole("button", { name: "Save" }),
    );
    await waitFor(() => expect(patchCalls).toHaveLength(1));
    expect(patchCalls[0]!.body).toMatchObject({
      missed_run_grace_minutes: 45,
      reasoning_effort_override: "high",
      results_to_mode: "thread",
      runs_in_mode: "new_thread",
    });
  });

  it("enforces Look Around canEdit for shared colleague Agents, preserves concurrent focus draft on save, and validates 1000 Unicode code points", async () => {
    const runtime = createTestTeamHubRuntime();
    const patchCalls: Array<{ agentId: string; body: unknown }> = [];
    const runCalls: string[] = [];
    let resolveFirstPatch!: () => void;
    let patchCount = 0;

    runtime.server
      .on("GET", "/v0/me", () => ({
        account: { email: "alice@example.test", id: "acct-alice" },
        actors: [
          {
            display_name: "Alice",
            id: "actor-human",
            kind: "human",
            tenant_id: TENANT_ID,
          },
        ],
      }))
      .on("GET", "/v0/tenants/{tenantId}/routines", () => ({
        items: [],
        page: { has_more: false },
      }))
      .on("GET", "/v0/tenants/{tenantId}/rooms", () => ({
        items: sampleRooms(),
        page: { has_more: false },
      }))
      .on("GET", "/v0/tenants/{tenantId}/agents", () => ({
        items: [
          {
            actor: {
              id: "actor-owned",
              tenant_id: TENANT_ID,
              kind: "agent",
              display_name: "Owned Agent",
            },
            agent_management_id: "mgmt-owned",
            agent_type: "general",
            created_by: {
              id: "actor-human",
              tenant_id: TENANT_ID,
              kind: "human",
              display_name: "Alice",
            },
            status: "active",
            tenant_id: TENANT_ID,
          },
          {
            actor: {
              id: "actor-shared",
              tenant_id: TENANT_ID,
              kind: "agent",
              display_name: "Colleague Agent",
            },
            agent_management_id: "mgmt-shared",
            agent_type: "general",
            created_by: {
              id: "actor-colleague",
              tenant_id: TENANT_ID,
              kind: "human",
              display_name: "Bob",
            },
            status: "active",
            tenant_id: TENANT_ID,
          },
        ],
        page: { has_more: false },
      }))
      .on(
        "GET",
        "/v0/tenants/{tenantId}/agents/{agentId}/look-around",
        ({ params }) => ({
          agent_actor_id: params.agentId!,
          enabled: true,
          cadence_preset: "weekdays_4h",
          interval_hours: 4,
          weekdays_only: true,
          active_hours_start: 8,
          active_hours_end: 20,
          timezone: "UTC",
          max_duration_sec: 300,
          consecutive_failures: 0,
          focus_prompt: "Initial focus",
          scope_repos: [],
          scope_channels: [],
          last_status: "succeeded",
        }),
      )
      .on(
        "PATCH",
        "/v0/tenants/{tenantId}/agents/{agentId}/look-around",
        ({ body, params }) => {
          patchCalls.push({ agentId: params.agentId!, body });
          patchCount += 1;
          const payload = body as { focus_prompt?: string };
          const responseObj = {
            agent_actor_id: params.agentId!,
            enabled: true,
            cadence_preset: "weekdays_4h",
            interval_hours: 4,
            weekdays_only: true,
            active_hours_start: 8,
            active_hours_end: 20,
            timezone: "UTC",
            max_duration_sec: 300,
            consecutive_failures: 0,
            focus_prompt: payload.focus_prompt ?? "",
            scope_repos: [],
            scope_channels: [],
            last_status: "succeeded",
          };
          if (patchCount === 1) {
            return new Promise((resolve) => {
              resolveFirstPatch = () => resolve(responseObj);
            });
          }
          return responseObj;
        },
      )
      .on(
        "POST",
        "/v0/tenants/{tenantId}/agents/{agentId}/look-around/run",
        ({ params }) => {
          runCalls.push(params.agentId!);
          return new Response(null, { status: 403 });
        },
      );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter initialEntries={[`/t/${TENANT_ID}/automations`]}>
            <Routes>
              <Route
                element={<RoutinesPage />}
                path="/t/:tenantId/automations"
              />
            </Routes>
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    fireEvent.click(screen.getByRole("tab", { name: "Look Around" }));

    // P2-7: Shared colleague Agent is view-only (hides Save & Run now, disables textarea, shows owner-only hint).
    const sharedCard = await screen.findByTestId(
      "automations-look-around-card-actor-shared",
    );
    expect(
      await within(sharedCard).findByTestId(
        "automations-look-around-readonly-actor-shared",
      ),
    ).toBeVisible();
    expect(
      within(sharedCard).getByTestId(
        "automations-look-around-focus-actor-shared",
      ),
    ).toBeDisabled();
    expect(
      within(sharedCard).queryByRole("button", { name: /^Save focus/ }),
    ).toBeNull();
    expect(
      within(sharedCard).queryByRole("button", { name: /^Run sweep now/ }),
    ).toBeNull();
    expect(runCalls).toHaveLength(0);

    // P2-8: Typing draft B while draft A is saving must NOT wipe draft B when draft A resolves.
    const ownedCard = screen.getByTestId(
      "automations-look-around-card-actor-owned",
    );
    const ownedFocus = await within(ownedCard).findByTestId(
      "automations-look-around-focus-actor-owned",
    );
    expect(ownedFocus).not.toHaveAttribute("maxlength");
    fireEvent.change(ownedFocus, { target: { value: "Draft A" } });
    fireEvent.click(
      within(ownedCard).getByRole("button", { name: "Save focus Owned Agent" }),
    );
    await waitFor(() => expect(patchCalls).toHaveLength(1));

    // User types Draft B while Draft A PATCH is still in flight.
    fireEvent.change(ownedFocus, { target: { value: "Draft B concurrent" } });
    await act(async () => {
      resolveFirstPatch();
    });
    expect(ownedFocus).toHaveValue("Draft B concurrent");

    // P2-9: Unicode code points (600 emojis = 1200 UTF-16 units <= 1000 runes allowed; 1001 emojis rejected).
    const sixHundredEmojis = "🔥".repeat(600);
    fireEvent.change(ownedFocus, { target: { value: sixHundredEmojis } });
    expect(
      within(ownedCard).getByTestId(
        "automations-look-around-counter-actor-owned",
      ),
    ).toHaveTextContent("600 / 1000");
    const saveBtn = within(ownedCard).getByRole("button", {
      name: "Save focus Owned Agent",
    });
    expect(saveBtn).toBeEnabled();
    fireEvent.click(saveBtn);
    await waitFor(() => expect(patchCalls).toHaveLength(2));
    expect(patchCalls[1]).toEqual({
      agentId: "actor-owned",
      body: { focus_prompt: sixHundredEmojis },
    });

    const tooManyEmojis = "🔥".repeat(1001);
    fireEvent.change(ownedFocus, { target: { value: tooManyEmojis } });
    expect(
      within(ownedCard).getByTestId(
        "automations-look-around-counter-actor-owned",
      ),
    ).toHaveTextContent("1001 / 1000");
    expect(within(ownedCard).getByRole("alert")).toHaveTextContent(
      "Focus guidance must be 1,000 characters or fewer.",
    );
    expect(saveBtn).toBeDisabled();
  });
});
