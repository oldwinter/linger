import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { clearToasts, getToastsSnapshot } from "@/components/ui/toast-store";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubRoomListItem,
  TeamHubRoutine,
  TeamHubWorkItem,
} from "@/features/teamhub/teamhub-types";
import { setLanguage } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { LiveCenterAutomationsSection } from "./live-center-automations";
import { LiveCenterPanel } from "./live-center-panel";

function teamHubErrorResponse(
  status: number,
  code: string,
  message: string,
): Response {
  return new Response(JSON.stringify({ error: { code, message } }), {
    headers: { "Content-Type": "application/json" },
    status,
  });
}

function makeRoom(
  tenantId: string,
  ownerActor: TeamHubRoomListItem["created_by"],
  id: string,
  agentName: string,
  agentId: string,
): TeamHubRoomListItem {
  return {
    created_at: "2026-12-01T00:00:00Z",
    created_by: ownerActor,
    direct_peer: {
      display_name: agentName,
      id: agentId,
      kind: "agent",
      tenant_id: tenantId,
    },
    id,
    kind: "direct",
    latest_room_seq: 5,
    name: agentName,
    read_through_room_seq: 5,
    tenant_id: tenantId,
    unread_mention_count: 0,
    unread_message_count: 0,
    updated_at: "2026-12-12T10:00:00Z",
  };
}

function makeRoutine(
  tenantId: string,
  ownerActorId: string,
  overrides: Partial<TeamHubRoutine> & { id: string; room_id: string },
): TeamHubRoutine {
  return {
    cadence: { hour: 9, kind: "daily", minute: 0, timezone: "UTC" },
    created_at: "2026-12-01T00:00:00Z",
    created_by_actor_id: ownerActorId,
    enabled: true,
    instruction: "Summarize daily PR status",
    name: "Morning PR digest",
    next_run_at: "2026-12-13T09:00:00Z",
    revision: 3,
    tenant_id: tenantId,
    updated_at: "2026-12-12T00:00:00Z",
    ...overrides,
  } as TeamHubRoutine;
}

describe("LiveCenterAutomationsSection", () => {
  beforeEach(() => {
    clearToasts();
  });

  afterEach(async () => {
    clearToasts();
    await setLanguage("en");
  });

  it("survives Go JSON null routine fields (name, instruction, cadence, items) with localized Automation fallback", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const owner = runtime.seed.identity.actors[0]!;
    const roomA = makeRoom(tenantId, owner, "room-a", "Codex", "actor-codex");
    const roomB = makeRoom(tenantId, owner, "room-b", "Atlas", "actor-atlas");

    runtime.server.on("GET", "/v0/tenants/{tenantId}/routines", () => ({
      items: [
        null,
        {
          ...makeRoutine(tenantId, owner.id, {
            id: "rt-null-cadence",
            name: "Ignored null cadence",
            room_id: "room-a",
          }),
          cadence: null,
        },
        {
          ...makeRoutine(tenantId, owner.id, {
            id: "rt-empty-cadence-kind",
            name: "Ignored empty cadence kind",
            room_id: "room-a",
          }),
          cadence: { kind: "" },
        },
        {
          ...makeRoutine(tenantId, owner.id, {
            id: "rt-null-name",
            instruction: "Check staging health\nSecond line",
            room_id: "room-a",
          }),
          name: null,
        },
        {
          ...makeRoutine(tenantId, owner.id, {
            id: "rt-empty-all",
            room_id: "room-a",
          }),
          instruction: null,
          name: null,
        },
      ],
      page: { has_more: false },
    }));

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    const view = render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <LiveCenterAutomationsSection
            agentActorId={null}
            nowMs={Date.parse("2026-12-12T12:00:00Z")}
            onJumpToRoom={vi.fn()}
            query=""
            rooms={[roomA, roomB]}
            tenantId={tenantId}
          />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(await screen.findByText("Check staging health")).toBeVisible();
    const unnamed = screen.getAllByRole("button", {
      name: /^Run now Untitled automation · Codex/,
    });
    expect(unnamed).toHaveLength(2);
    expect(unnamed[0]).toHaveAccessibleName(
      /^Run now Untitled automation · Codex · .+ \(2\/2\)$/,
    );
    expect(unnamed[1]).toHaveAccessibleName(
      /^Run now Untitled automation · Codex · .+ \(1\/2\)$/,
    );
    for (const button of unnamed) {
      expect(button).not.toHaveAccessibleName(
        /rt-|room-a|Check staging|Second line/,
      );
    }
    expect(screen.getByText("Untitled automation")).toBeVisible();
    expect(screen.queryByText("Ignored null cadence")).toBeNull();
    expect(screen.queryByText("Ignored empty cadence kind")).toBeNull();

    await setLanguage("zh-CN");
    view.rerender(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <LiveCenterAutomationsSection
            agentActorId={null}
            nowMs={Date.parse("2026-12-12T12:00:00Z")}
            onJumpToRoom={vi.fn()}
            query=""
            rooms={[roomA, roomB]}
            tenantId={tenantId}
          />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(
      screen.getByText(zhCN.actionCenter.untitledAutomation),
    ).toBeVisible();
  });

  it.each(["en", "zh-CN"] as const)(
    "targets same-name automations by room across filtering and reordering (%s)",
    async (language) => {
      await setLanguage(language);
      const { routinePause, routineRunNow } =
        language === "en"
          ? { routinePause: "Pause", routineRunNow: "Run now" }
          : zhCN.agentTaskSidebar;
      const runtime = createTestTeamHubRuntime();
      const tenantId = runtime.seed.tenant.id;
      const owner = runtime.seed.identity.actors[0]!;
      const rooms = ["Atlas", "Nova"].map((name, index) =>
        makeRoom(tenantId, owner, `room-${index}`, name, `agent-${index}`),
      );
      const items = rooms.map((room, index) =>
        makeRoutine(tenantId, owner.id, {
          id: `private-${index}`,
          name: "Digest",
          room_id: room.id,
        }),
      );
      const calls = vi.fn();
      runtime.server
        .on("GET", "/v0/tenants/{tenantId}/routines", () => ({
          items,
          page: { has_more: false },
        }))
        .on("POST", "/v0/routines/{routineId}/run", ({ params }) => {
          calls("run", params.routineId);
          return items.find((item) => item.id === params.routineId);
        })
        .on("PATCH", "/v0/routines/{routineId}", ({ params, body }) => {
          calls("toggle", params.routineId, body);
          return items.find((item) => item.id === params.routineId);
        });
      const client = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      const section = (query: string) => (
        <QueryClientProvider client={client}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <LiveCenterAutomationsSection
              agentActorId={null}
              compact
              nowMs={0}
              onJumpToRoom={vi.fn()}
              query={query}
              rooms={rooms}
              tenantId={tenantId}
            />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      );
      const view = render(section(""));
      const run = `${routineRunNow} Digest · Nova`;
      fireEvent.click(await screen.findByRole("button", { name: run }));
      await waitFor(() =>
        expect(calls).toHaveBeenCalledWith("run", "private-1"),
      );
      view.rerender(section("Atlas"));
      expect(screen.queryByRole("button", { name: run })).toBeNull();
      items.reverse();
      await client.invalidateQueries();
      view.rerender(section(""));
      expect(screen.getAllByRole("listitem")[0]).toHaveAttribute(
        "data-testid",
        "live-center-routine-private-1",
      );
      fireEvent.click(
        screen.getByRole("button", { name: `${routinePause} Digest · Atlas` }),
      );
      await waitFor(() =>
        expect(calls.mock.calls).toEqual([
          ["run", "private-1"],
          ["toggle", "private-0", { enabled: false, expected_revision: 3 }],
        ]),
      );
    },
  );

  it("isolates per-routine locks so toggling Routine B while Routine A is in flight never unlocks Routine A or emits duplicate PATCH/POST", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const owner = runtime.seed.identity.actors[0]!;
    const room = makeRoom(
      tenantId,
      owner,
      "room-codex",
      "Codex",
      "actor-codex",
    );

    const routinesById = new Map<string, TeamHubRoutine>([
      [
        "rt-a",
        makeRoutine(tenantId, owner.id, {
          id: "rt-a",
          name: "Morning digest",
          revision: 3,
          room_id: "room-codex",
        }),
      ],
      [
        "rt-b",
        makeRoutine(tenantId, owner.id, {
          id: "rt-b",
          name: "Evening digest",
          revision: 5,
          room_id: "room-codex",
        }),
      ],
    ]);

    const patchCalls: Array<{ expectedRevision: unknown; routineId: string }> =
      [];
    const runCalls: string[] = [];
    const patchResolvers = new Map<string, () => void>();
    const runResolvers = new Map<string, () => void>();

    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/routines", () => ({
        items: [...routinesById.values()],
        page: { has_more: false },
      }))
      .on("PATCH", "/v0/routines/{routineId}", ({ body, params }) => {
        const routineId = params.routineId!;
        const payload = body as {
          enabled?: boolean;
          expected_revision?: number;
        };
        patchCalls.push({
          expectedRevision: payload.expected_revision,
          routineId,
        });
        return new Promise<TeamHubRoutine>((resolve) => {
          patchResolvers.set(routineId, () => {
            const current = routinesById.get(routineId)!;
            const updated: TeamHubRoutine = {
              ...current,
              enabled: payload.enabled ?? current.enabled,
              revision: current.revision + 1,
            };
            routinesById.set(routineId, updated);
            resolve(updated);
          });
        });
      })
      .on("POST", "/v0/routines/{routineId}/run", ({ params }) => {
        const routineId = params.routineId!;
        runCalls.push(routineId);
        return new Promise<TeamHubRoutine>((resolve) => {
          runResolvers.set(routineId, () => {
            resolve(routinesById.get(routineId)!);
          });
        });
      });

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <LiveCenterAutomationsSection
            agentActorId={null}
            nowMs={Date.parse("2026-12-12T12:00:00Z")}
            onJumpToRoom={vi.fn()}
            query=""
            rooms={[room]}
            tenantId={tenantId}
          />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const rowA = await screen.findByTestId("live-center-routine-rt-a");
    const rowB = screen.getByTestId("live-center-routine-rt-b");
    const pauseA = within(rowA).getByRole("button", {
      name: "Pause Morning digest · Codex",
    });
    const pauseB = within(rowB).getByRole("button", {
      name: "Pause Evening digest · Codex",
    });
    const runA = within(rowA).getByRole("button", {
      name: "Run now Morning digest · Codex",
    });

    // Start toggling Routine A -> Routine A locks, Routine B remains interactive.
    fireEvent.click(pauseA);
    await waitFor(() => expect(pauseA).toBeDisabled());
    expect(runA).toBeDisabled();
    expect(pauseB).not.toBeDisabled();

    // Toggle Routine B while Routine A is in flight -> Routine A MUST stay disabled.
    fireEvent.click(pauseB);
    await waitFor(() => expect(pauseB).toBeDisabled());
    expect(pauseA).toBeDisabled();
    expect(runA).toBeDisabled();

    // Re-clicking Routine A while in flight cannot emit a duplicate PATCH with stale revision.
    fireEvent.click(pauseA);
    fireEvent.click(runA);
    expect(patchCalls.filter((call) => call.routineId === "rt-a")).toHaveLength(
      1,
    );
    expect(runCalls).toHaveLength(0);

    // Settling Routine B first unlocks Routine B while keeping Routine A locked.
    patchResolvers.get("rt-b")?.();
    await waitFor(() =>
      expect(
        within(rowB).getByRole("button", {
          name: "Resume Evening digest · Codex",
        }),
      ).not.toBeDisabled(),
    );
    expect(pauseA).toBeDisabled();

    // Settling Routine A finally unlocks Routine A with exactly one PATCH sent.
    patchResolvers.get("rt-a")?.();
    await waitFor(() =>
      expect(
        within(rowA).getByRole("button", {
          name: "Resume Morning digest · Codex",
        }),
      ).not.toBeDisabled(),
    );
    expect(patchCalls.filter((call) => call.routineId === "rt-a")).toHaveLength(
      1,
    );

    // Re-enable Routine B and test Run now synchronous double-click guard.
    const resumeB = within(rowB).getByRole("button", {
      name: "Resume Evening digest · Codex",
    });
    fireEvent.click(resumeB);
    await waitFor(() => expect(patchResolvers.has("rt-b")).toBe(true));
    patchResolvers.get("rt-b")?.();
    const runB = await within(rowB).findByRole("button", {
      name: "Run now Evening digest · Codex",
    });
    fireEvent.click(runB);
    fireEvent.click(runB);
    await waitFor(() => expect(runB).toBeDisabled());
    expect(runCalls.filter((id) => id === "rt-b")).toHaveLength(1);
    runResolvers.get("rt-b")?.();
    await waitFor(() => expect(runB).not.toBeDisabled());
  });

  it("surfaces danger toasts and invalidates routine cache on HTTP 500 and HTTP 409 failures", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const owner = runtime.seed.identity.actors[0]!;
    const room = makeRoom(
      tenantId,
      owner,
      "room-codex",
      "Codex",
      "actor-codex",
    );

    let fetchCount = 0;
    let patchAttempt = 0;

    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/routines", () => {
        fetchCount += 1;
        return {
          items: [
            makeRoutine(tenantId, owner.id, {
              id: "rt-err",
              name: "Health check",
              revision: fetchCount,
              room_id: "room-codex",
            }),
          ],
          page: { has_more: false },
        };
      })
      .on("PATCH", "/v0/routines/{routineId}", () => {
        patchAttempt += 1;
        return patchAttempt === 1
          ? teamHubErrorResponse(500, "INTERNAL_ERROR", "Database unavailable")
          : teamHubErrorResponse(
              409,
              "CONFLICT",
              "Revision mismatch, refresh and retry",
            );
      })
      .on("POST", "/v0/routines/{routineId}/run", () =>
        teamHubErrorResponse(500, "INTERNAL_ERROR", "Runner unavailable"),
      );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <LiveCenterAutomationsSection
            agentActorId={null}
            nowMs={Date.parse("2026-12-12T12:00:00Z")}
            onJumpToRoom={vi.fn()}
            query=""
            rooms={[room]}
            tenantId={tenantId}
          />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const row = await screen.findByTestId("live-center-routine-rt-err");
    const pauseBtn = within(row).getByRole("button", {
      name: "Pause Health check · Codex",
    });
    const runBtn = within(row).getByRole("button", {
      name: "Run now Health check · Codex",
    });
    const initialFetches = fetchCount;

    // HTTP 500 on PATCH surfaces a danger toast and triggers cache refresh.
    fireEvent.click(pauseBtn);
    await waitFor(() =>
      expect(getToastsSnapshot().some((toast) => toast.tone === "danger")).toBe(
        true,
      ),
    );
    await waitFor(() => expect(fetchCount).toBeGreaterThan(initialFetches));
    expect(pauseBtn).not.toBeDisabled();

    // HTTP 409 on PATCH surfaces the conflict danger toast and refreshes revision.
    clearToasts();
    const fetchesBeforeConflict = fetchCount;
    fireEvent.click(pauseBtn);
    await waitFor(() =>
      expect(
        getToastsSnapshot().some(
          (toast) =>
            toast.tone === "danger" &&
            toast.message.includes("Revision mismatch, refresh and retry"),
        ),
      ).toBe(true),
    );
    await waitFor(() =>
      expect(fetchCount).toBeGreaterThan(fetchesBeforeConflict),
    );
    expect(pauseBtn).not.toBeDisabled();

    // HTTP 500 on POST /run surfaces a danger toast and unlocks the button.
    clearToasts();
    fireEvent.click(runBtn);
    await waitFor(() =>
      expect(getToastsSnapshot().some((toast) => toast.tone === "danger")).toBe(
        true,
      ),
    );
    expect(runBtn).not.toBeDisabled();
  });

  it("keeps header subtitle, Live tab badge, and filter popover In progress count 1:1 with overlapping running tasks", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const owner = runtime.seed.identity.actors[0]!;
    const codexActor = {
      display_name: "Codex",
      id: "actor-codex",
      kind: "agent" as const,
      tenant_id: tenantId,
    };
    const room = makeRoom(
      tenantId,
      owner,
      "room-codex",
      "Codex",
      "actor-codex",
    );

    const workItems: TeamHubWorkItem[] = [
      {
        assignees: [
          {
            actor: codexActor,
            assigned_at: "2026-12-12T09:00:00Z",
            assigned_by: owner,
          },
        ],
        created_at: "2026-12-12T09:00:00Z",
        created_by: owner,
        description: "",
        explicit_access_grants: [],
        external_links: [],
        id: "wi-overlap-1",
        kind: "task",
        number: 51,
        origin_room_id: "room-codex",
        origin_room_name: "Codex",
        priority: "high",
        referenced_actors: [],
        state: "in_progress",
        tenant_id: tenantId,
        title: "Overlapping task item",
        updated_at: "2026-12-12T11:30:00Z",
        updated_by: codexActor,
        version: 1,
      },
      {
        assignees: [
          {
            actor: codexActor,
            assigned_at: "2026-12-12T09:00:00Z",
            assigned_by: owner,
          },
        ],
        created_at: "2026-12-12T09:00:00Z",
        created_by: owner,
        description: "",
        explicit_access_grants: [],
        external_links: [],
        id: "wi-plain-2",
        kind: "task",
        number: 52,
        origin_room_id: "room-codex",
        origin_room_name: "Codex",
        priority: "medium",
        referenced_actors: [],
        state: "in_progress",
        tenant_id: tenantId,
        title: "Second in-progress item",
        updated_at: "2026-12-12T11:20:00Z",
        updated_by: codexActor,
        version: 1,
      },
    ];

    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/work-items", () => ({
        items: workItems,
        page: { has_more: false },
      }))
      .on("GET", "/v0/tenants/{tenantId}/inbox/needs-you", () => ({
        counts: { needs_you: 0, snoozed: 0, waiting: 0 },
        decisions: [],
        generated_at: "2026-12-12T12:00:00Z",
        herdr_terminals: [],
        waiting_work_items: [],
      }))
      .on("GET", "/v0/tenants/{tenantId}/agents", () => ({
        items: [{ actor: codexActor }],
        page: { has_more: false },
      }))
      .on("GET", "/v0/tenants/{tenantId}/routines", () => ({
        items: [],
        page: { has_more: false },
      }));

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <LiveCenterPanel
              currentActorId={owner.id}
              failedRoomIds={[]}
              mode="sidebar"
              rooms={[room]}
              runningRoomIds={["room-codex"]}
              runningTasks={[
                {
                  assignee_agent_id: "actor-codex",
                  assignee_name: "Codex",
                  origin_room_id: "room-codex",
                  started_at: "2026-12-12T11:50:00Z",
                  status: "running",
                  task_id: "task-overlap-1",
                  title: "Overlapping task item",
                  work_item_id: "wi-overlap-1",
                },
              ]}
              tenantId={tenantId}
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    // Wait for work items to load and verify Live tab shows 2 (deduplicated, not 3)
    // while the header subtitle summarizes active live execution count without repeating the tab.
    expect(
      await screen.findByTestId("live-center-work-item-wi-plain-2"),
    ).toBeVisible();
    expect(screen.getByText("1 running now")).toBeVisible();

    // Live tab badge shows 2; All tab omits redundant duplicate 2.
    const liveTab = screen.getByTestId("live-center-tab-live");
    expect(liveTab).toHaveTextContent("Live2");
    expect(screen.getByTestId("live-center-tab-all")).toHaveTextContent(
      /^All$/,
    );

    // Filter popover "In progress" row also shows 2 (1:1 match).
    fireEvent.click(screen.getByTestId("live-center-filter-button"));
    const popover = screen.getByTestId("live-center-filter-popover");
    const inProgressBtn = within(popover).getByRole("button", {
      name: /In progress/,
    });
    expect(inProgressBtn).toHaveTextContent("In progress2");
  });

  it("uses tenant-level routines across >12 rooms and displays App Listeners alongside scheduled Automations", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const owner = runtime.seed.identity.actors[0]!;
    const rooms = Array.from({ length: 15 }, (_, idx) =>
      makeRoom(
        tenantId,
        owner,
        `room-${idx + 1}`,
        `Agent ${idx + 1}`,
        `actor-${idx + 1}`,
      ),
    );

    const listenerRoutine: TeamHubRoutine = {
      created_at: "2026-12-01T00:00:00Z",
      created_by_actor_id: owner.id,
      enabled: true,
      id: "rt-listener-gmail",
      instruction: "Watch Gmail inbox",
      listener: { app: "gmail" },
      name: "Inbox triage",
      revision: 1,
      room_id: "room-15",
      updated_at: "2026-12-12T10:00:00Z",
    };

    const room15Scheduled = makeRoutine(tenantId, owner.id, {
      id: "rt-room-15",
      name: "Room 15 digest",
      room_id: "room-15",
    });

    runtime.server.on("GET", "/v0/tenants/{tenantId}/routines", () => ({
      items: [room15Scheduled, listenerRoutine],
      page: { has_more: false },
    }));

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <LiveCenterAutomationsSection
            agentActorId={null}
            nowMs={Date.parse("2026-12-12T12:00:00Z")}
            onJumpToRoom={vi.fn()}
            query=""
            rooms={rooms}
            tenantId={tenantId}
          />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(await screen.findByText("Room 15 digest")).toBeVisible();
    const listenerRow = screen.getByTestId(
      "live-center-routine-rt-listener-gmail",
    );
    expect(within(listenerRow).getByText("Inbox triage")).toBeVisible();
    expect(within(listenerRow).getByText("Listening")).toBeVisible();
    // Listener supports Pause/Resume but not Run now.
    expect(
      within(listenerRow).queryByRole("button", { name: /^Run now/ }),
    ).toBeNull();
    expect(
      within(listenerRow).getByRole("button", {
        name: "Pause Inbox triage · Agent 15",
      }),
    ).toBeVisible();
  });

  it("excludes early-matched once_wait routines (enabled=false, event_triggered, future run_at) as completed", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const owner = runtime.seed.identity.actors[0]!;
    const room = makeRoom(
      tenantId,
      owner,
      "room-codex",
      "Codex",
      "actor-codex",
    );

    const earlyMatchedWait = makeRoutine(tenantId, owner.id, {
      cadence: {
        kind: "once_wait",
        run_at: "2027-01-10T12:00:00Z",
        timezone: "UTC",
        wait_event_key: "oldwinter/linger#77",
        wait_event_source: "github",
      },
      enabled: false,
      id: "rt-early-matched",
      last_fire_status: "event_triggered",
      name: "Early matched CI wait",
      next_run_at: undefined,
      room_id: "room-codex",
    });
    const manuallyPausedWait = makeRoutine(tenantId, owner.id, {
      ...earlyMatchedWait,
      id: "rt-paused-wait",
      last_fire_status: undefined,
      name: "Paused CI wait",
    });

    runtime.server.on("GET", "/v0/tenants/{tenantId}/routines", () => ({
      items: [earlyMatchedWait, manuallyPausedWait],
      page: { has_more: false },
    }));

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <LiveCenterAutomationsSection
            agentActorId={null}
            nowMs={Date.parse("2026-12-12T12:00:00Z")}
            onJumpToRoom={vi.fn()}
            query=""
            rooms={[room]}
            tenantId={tenantId}
          />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(
      await screen.findByTestId("live-center-routine-rt-paused-wait"),
    ).toBeVisible();
    expect(
      screen.queryByTestId("live-center-routine-rt-early-matched"),
    ).toBeNull();
  });

  it("displays the Schedule tab count consistently across tabs, omits zero, and links truncated All-view previews to the full Schedule tab", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const owner = runtime.seed.identity.actors[0]!;
    const codexActor = {
      display_name: "Codex",
      id: "actor-codex",
      kind: "agent" as const,
      tenant_id: tenantId,
    };
    const atlasActor = {
      display_name: "Atlas",
      id: "actor-atlas",
      kind: "agent" as const,
      tenant_id: tenantId,
    };
    const activeRoom = makeRoom(
      tenantId,
      owner,
      "room-codex",
      "Codex",
      "actor-codex",
    );
    const atlasRoom = makeRoom(
      tenantId,
      owner,
      "room-atlas",
      "Atlas",
      "actor-atlas",
    );
    const archivedRoom: TeamHubRoomListItem = {
      ...makeRoom(tenantId, owner, "room-archived", "Archived", "actor-old"),
      archived_at: "2026-12-01T00:00:00Z",
    };

    const tenActiveRoutines: TeamHubRoutine[] = Array.from(
      { length: 10 },
      (_, idx) =>
        makeRoutine(tenantId, owner.id, {
          enabled: idx < 8,
          id: `rt-live-${idx + 1}`,
          name: `Automation ${idx + 1}`,
          next_run_at: `2026-12-13T${String(idx + 1).padStart(2, "0")}:00:00Z`,
          room_id: idx < 7 ? "room-codex" : "room-atlas",
        }),
    );
    const completedOneShot = makeRoutine(tenantId, owner.id, {
      cadence: {
        kind: "once",
        run_at: "2026-12-01T00:00:00Z",
        timezone: "UTC",
      },
      enabled: false,
      id: "rt-completed-once",
      last_fire_status: "fired",
      name: "Completed one-shot",
      next_run_at: undefined,
      room_id: "room-codex",
    });
    const archivedRoomRoutine = makeRoutine(tenantId, owner.id, {
      id: "rt-archived-room",
      name: "Archived room routine",
      room_id: "room-archived",
    });

    let routinesPayload: TeamHubRoutine[] = [];
    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/work-items", () => ({
        items: [],
        page: { has_more: false },
      }))
      .on("GET", "/v0/tenants/{tenantId}/inbox/needs-you", () => ({
        counts: { needs_you: 0, snoozed: 0, waiting: 0 },
        decisions: [],
        generated_at: "2026-12-12T12:00:00Z",
        herdr_terminals: [],
        waiting_work_items: [],
      }))
      .on("GET", "/v0/tenants/{tenantId}/agents", () => ({
        items: [{ actor: codexActor }, { actor: atlasActor }],
        page: { has_more: false },
      }))
      .on("GET", "/v0/tenants/{tenantId}/routines", () => ({
        items: routinesPayload,
        page: { has_more: false },
      }));

    // 1. Zero automations: Schedule option inside Filter popover hides the count badge.
    const emptyQueryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const emptyView = render(
      <QueryClientProvider client={emptyQueryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <LiveCenterPanel
              currentActorId={owner.id}
              failedRoomIds={[]}
              mode="sidebar"
              rooms={[activeRoom, atlasRoom, archivedRoom]}
              runningRoomIds={[]}
              tenantId={tenantId}
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );
    fireEvent.click(screen.getByTestId("live-center-filter-button"));
    await waitFor(() =>
      expect(
        screen.getByTestId("live-center-filter-view-schedule"),
      ).toHaveTextContent(/^Schedule$/),
    );
    emptyView.unmount();

    // 2. Ten visible automations (+ completed one-shot + archived room routine excluded).
    routinesPayload = [
      ...tenActiveRoutines,
      completedOneShot,
      archivedRoomRoutine,
    ];
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const view = render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <LiveCenterPanel
              currentActorId={owner.id}
              failedRoomIds={[]}
              mode="sidebar"
              rooms={[activeRoom, atlasRoom, archivedRoom]}
              runningRoomIds={[]}
              tenantId={tenantId}
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const readScheduleFilterText = () => {
      fireEvent.click(screen.getByTestId("live-center-filter-button"));
      const text =
        screen.getByTestId("live-center-filter-view-schedule").textContent ??
        "";
      fireEvent.click(screen.getByTestId("live-center-filter-button"));
      return text;
    };

    // All view shows 6 preview items with header count 10 and a "View 4 more" jump button.
    const automationsSection = await screen.findByTestId(
      "live-center-automations-section",
    );
    expect(within(automationsSection).getByText("10")).toBeVisible();
    expect(readScheduleFilterText()).toBe("Schedule10");
    expect(within(automationsSection).getAllByRole("listitem")).toHaveLength(6);
    const viewMoreBtn = screen.getByTestId("live-center-automations-view-all");
    expect(viewMoreBtn).toHaveTextContent("View 4 more");

    // Switching to Needs you or Live tabs preserves the Schedule count of 10 in the filter popover.
    fireEvent.click(screen.getByTestId("live-center-tab-needs-you"));
    expect(readScheduleFilterText()).toBe("Schedule10");
    fireEvent.click(screen.getByTestId("live-center-tab-live"));
    expect(readScheduleFilterText()).toBe("Schedule10");

    // Filtering narrows section entries while keeping the workspace total (10) in the filter popover.
    fireEvent.click(screen.getByTestId("live-center-tab-all"));
    fireEvent.change(screen.getByTestId("live-center-search"), {
      target: { value: "Atlas" },
    });
    expect(readScheduleFilterText()).toBe("Schedule10");
    expect(
      within(
        screen.getByTestId("live-center-automations-section"),
      ).getAllByRole("listitem"),
    ).toHaveLength(3);
    expect(
      screen.queryByTestId("live-center-automations-view-all"),
    ).not.toBeInTheDocument();

    // Clearing search restores the preview button; clicking it opens the full Schedule view (all 10 items).
    fireEvent.change(screen.getByTestId("live-center-search"), {
      target: { value: "" },
    });
    fireEvent.click(screen.getByTestId("live-center-automations-view-all"));
    fireEvent.click(screen.getByTestId("live-center-filter-button"));
    expect(
      screen.getByTestId("live-center-filter-view-schedule"),
    ).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(screen.getByTestId("live-center-filter-button"));
    expect(
      within(
        screen.getByTestId("live-center-automations-section"),
      ).getAllByRole("listitem"),
    ).toHaveLength(10);
    expect(
      screen.queryByTestId("live-center-automations-view-all"),
    ).not.toBeInTheDocument();

    // Verify zh-CN localization of the Schedule count and preview button.
    await setLanguage("zh-CN");
    fireEvent.click(screen.getByTestId("live-center-tab-all"));
    view.rerender(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <LiveCenterPanel
              currentActorId={owner.id}
              failedRoomIds={[]}
              mode="sidebar"
              rooms={[activeRoom, atlasRoom, archivedRoom]}
              runningRoomIds={[]}
              tenantId={tenantId}
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );
    expect(readScheduleFilterText()).toBe(
      `${zhCN.actionCenter.viewSchedule}10`,
    );
    expect(
      screen.getByTestId("live-center-automations-view-all"),
    ).toHaveTextContent(
      zhCN.actionCenter.viewMoreItems.replace("{count}", "4"),
    );
  });

  it("keeps routine quick actions touch-visible without triggering row selection and preserves desktop hover/focus-within", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const owner = runtime.seed.identity.actors[0]!;
    const room = makeRoom(tenantId, owner, "room-rt", "Atlas", "agent-atlas");
    const routine = makeRoutine(tenantId, owner.id, {
      id: "rt-touch-2551",
      name: "Morning PR digest",
      room_id: room.id,
    });
    const runCalls = vi.fn();
    const toggleCalls = vi.fn();
    const onSelectRoutine = vi.fn();
    const onJumpToRoom = vi.fn();
    const onParentClick = vi.fn();

    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/routines", () => ({
        items: [routine],
        page: { has_more: false },
      }))
      .on("POST", "/v0/routines/{routineId}/run", ({ params }) => {
        runCalls(params.routineId);
        return routine;
      })
      .on("PATCH", "/v0/routines/{routineId}", ({ params, body }) => {
        toggleCalls(params.routineId, body);
        return { ...routine, enabled: false };
      });

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    const wrapper = document.createElement("div");
    document.body.appendChild(wrapper);
    wrapper.addEventListener("click", onParentClick);
    try {
      render(
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <LiveCenterAutomationsSection
              agentActorId={null}
              nowMs={Date.parse("2026-12-12T12:00:00Z")}
              onJumpToRoom={onJumpToRoom}
              onSelectRoutine={onSelectRoutine}
              query=""
              rooms={[room]}
              tenantId={tenantId}
            />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>,
        { container: wrapper.appendChild(document.createElement("div")) },
      );

      const actions = await screen.findByTestId(
        "live-center-routine-actions-rt-touch-2551",
      );
      expect(actions).toHaveClass(
        "opacity-0",
        "pointer-events-none",
        "group-hover/routine:opacity-100",
        "group-hover/routine:pointer-events-auto",
        "group-focus-within/routine:opacity-100",
        "group-focus-within/routine:pointer-events-auto",
        "[@media(hover:none),(pointer:coarse)]:opacity-100",
        "[@media(hover:none),(pointer:coarse)]:pointer-events-auto",
        "[@media(hover:none),(pointer:coarse)]:static",
        "[@media(hover:none),(pointer:coarse)]:basis-full",
        "[@media(hover:none),(pointer:coarse)]:bg-none",
        "[@media(hover:none),(pointer:coarse)]:px-0",
      );

      const buttons = within(actions).getAllByRole("button");
      expect(buttons).toHaveLength(3);
      for (const button of buttons) {
        expect(button).toHaveClass(
          "[@media(hover:none),(pointer:coarse)]:size-11",
        );
      }

      fireEvent.click(
        within(actions).getByRole("button", { name: /^Run now / }),
      );
      await waitFor(() =>
        expect(runCalls).toHaveBeenCalledWith("rt-touch-2551"),
      );

      const pauseBtn = within(actions).getByRole("button", { name: /^Pause / });
      await waitFor(() => expect(pauseBtn).toBeEnabled());
      fireEvent.click(pauseBtn);
      await waitFor(() =>
        expect(toggleCalls).toHaveBeenCalledWith("rt-touch-2551", {
          enabled: false,
          expected_revision: 3,
        }),
      );

      fireEvent.click(
        within(actions).getByRole("button", { name: /^Open in room / }),
      );
      expect(onJumpToRoom).toHaveBeenCalledWith("room-rt");
      expect(onSelectRoutine).not.toHaveBeenCalled();
      expect(onParentClick).not.toHaveBeenCalled();
    } finally {
      wrapper.removeEventListener("click", onParentClick);
      wrapper.remove();
    }
  });
});
