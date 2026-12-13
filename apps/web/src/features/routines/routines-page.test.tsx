// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { clearToasts, getToastsSnapshot } from "@/components/ui/toast-store";
import {
  roomRoutinesQueryKey,
  tenantRoutinesQueryKey,
} from "@/features/rooms/room-queries";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubRoomListItem,
  TeamHubRoutine,
} from "@/features/teamhub/teamhub-types";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";

import { RoutinesPage } from "./routines-page";

const TENANT_ID = "tenant-1";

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
      next_run_at: "2026-12-14T09:00:00Z",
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
        run_at: "2026-12-14T18:00:00Z",
      },
      watch_pr: {
        pr_subject: "oldwinter/linger#928",
        attempt: 1,
        max_attempts: 2,
        awaiting_push: false,
      },
      enabled: true,
      next_run_at: "2026-12-14T18:00:00Z",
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
  failList = false,
  rooms = sampleRooms(),
  routines = sampleRoutines(),
}: {
  failList?: boolean;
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
    items: [
      {
        actor: {
          id: "actor-anotherme",
          tenant_id: TENANT_ID,
          kind: "agent",
          display_name: "Another Me",
        },
        agent_management_id: "mgmt-1",
        status: "active",
      },
    ],
    page: { has_more: false },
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
  });
  runtime.server.on("POST", "/v0/routines/{routineId}/run", ({ params }) => {
    runCalls.push(params.routineId!);
    const target = currentRoutines.find(
      (item) => item.id === params.routineId,
    )!;
    return {
      ...target,
      last_fire_status: "fired",
      last_fire_at: "2026-12-13T10:05:00Z",
    };
  });
  runtime.server.on(
    "DELETE",
    "/v0/routines/{routineId}",
    ({ params, query }) => {
      deleteCalls.push({
        expectedRevision: query.get("expected_revision") ?? "",
        routineId: params.routineId!,
      });
      currentRoutines = currentRoutines.filter(
        (item) => item.id !== params.routineId,
      );
      return new Response(null, { status: 204 });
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
        next_run_at: "2026-12-14T09:00:00Z",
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
        <MemoryRouter initialEntries={[`/t/${TENANT_ID}/automations`]}>
          <Routes>
            <Route element={<RoutinesPage />} path="/t/:tenantId/automations" />
            <Route
              element={<div data-testid="room-chat-destination">Room Chat</div>}
              path="/t/:tenantId/rooms/:roomId/chat"
            />
          </Routes>
        </MemoryRouter>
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
      within(archivedRow).queryByRole("button", { name: "Run now" }),
    ).toBeNull();
    expect(
      within(archivedRow).queryByRole("button", { name: "Edit automation" }),
    ).toBeNull();
    expect(
      within(archivedRow).queryByRole("button", { name: "Delete automation" }),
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
    fireEvent.click(within(dailyRow).getByRole("button", { name: "Run now" }));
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
      within(dailyRow).getByRole("button", { name: "Delete automation" }),
    );
    expect(deleteCalls).toHaveLength(0);
    fireEvent.click(
      within(dailyRow).getByRole("button", {
        name: "Confirm delete automation",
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
  });

  it("edits an existing routine through RoutineDialog and invalidates caches", async () => {
    const { invalidateSpy, patchCalls } = renderRoutinesPage();
    const dailyRow = await screen.findByTestId(
      "global-routine-row-routine-daily",
    );

    fireEvent.click(
      within(dailyRow).getByRole("button", { name: "Edit automation" }),
    );
    const editDialog = await screen.findByRole("dialog", {
      name: "Edit automation",
    });
    expect(within(editDialog).getByText("Target: Another Me")).toBeVisible();
    fireEvent.change(within(editDialog).getByLabelText("Name (optional)"), {
      target: { value: "Executive Morning Briefing" },
    });
    fireEvent.click(within(editDialog).getByRole("button", { name: "Save" }));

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
    fireEvent.click(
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
});
