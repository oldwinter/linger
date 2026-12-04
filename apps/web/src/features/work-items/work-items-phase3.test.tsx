import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { Suspense } from "react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import { describe, expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubWorkItem } from "@/features/teamhub/teamhub-types";
import {
  createTestTeamHubRuntime,
  type TestTeamHubRuntime,
} from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";

import { WorkItemsPage } from "./work-items-page";
import { translate } from "@/i18n/language";
import { workItemsViewMessages as vm } from "./work-items-view.messages";

function renderDashboard(
  runtime: TestTeamHubRuntime,
  initialEntry = "/t/tenant-northstar/dashboard",
) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={queryClient}>
      <TeamHubRuntimeProvider runtime={runtime}>
        <MemoryRouter initialEntries={[initialEntry]}>
          <Suspense fallback={null}>
            <Routes>
              <Route
                element={<WorkItemsPage />}
                path="/t/:tenantId/dashboard"
              />
              <Route
                element={<WorkItemsPage />}
                path="/t/:tenantId/dashboard/:workItemId"
              />
            </Routes>
            <LocationProbe />
          </Suspense>
        </MemoryRouter>
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );
  return { queryClient };
}

function LocationProbe() {
  const location = useLocation();
  return (
    <span data-testid="location">
      {location.pathname}
      {location.search}
    </span>
  );
}

function makeItem(
  actor: TeamHubWorkItem["created_by"],
  override: Partial<TeamHubWorkItem> = {},
): TeamHubWorkItem {
  return {
    assignees: [],
    created_at: "2026-07-30T00:00:00Z",
    created_by: actor,
    description: "Initial issue description.",
    explicit_access_grants: [],
    id: "workitem-1",
    kind: "issue",
    number: 12,
    priority: "medium",
    referenced_actors: [],
    state: "open",
    tenant_id: "tenant-northstar",
    title: "Stabilize onboarding flow",
    updated_at: "2026-07-30T00:00:00Z",
    updated_by: actor,
    version: 1,
    ...override,
  };
}

describe("Work Items Dashboard Phase 3 features", () => {
  it("switches between Board and List views via URL query and renders table metadata and selection", async () => {
    const runtime = createTestTeamHubRuntime();
    const human = runtime.seed.identity.actors[0]!;
    const agent = runtime.seed.actors.find(
      (actor) => actor.id === "actor-codex",
    )!;
    runtime.seed.workItems = [
      makeItem(human, {
        assignees: [
          {
            actor: agent,
            assigned_at: "2026-07-30T00:00:00Z",
            assigned_by: human,
          },
        ],
        id: "workitem-issue",
        number: 12,
        origin_room_id: "room-all",
        priority: "urgent",
        state: "open",
        title: "Fix release script",
      }),
      makeItem(human, {
        id: "workitem-task",
        kind: "task",
        number: 18,
        priority: "high",
        state: "in_progress",
        task_execution: {
          control_revision: 1,
          control_settled_revision: 1,
          desired_control: "run",
          execution_revision: 1,
          execution_updated_at: "2026-07-30T01:00:00Z",
          generation: 1,
          pending_control: false,
          status: "running",
        },
        title: "Run nightly checks",
      }),
    ];

    renderDashboard(runtime);

    await screen.findByText("Fix release script");
    const boardToggle = screen.getByRole("button", { name: "Board" });
    const listToggle = screen.getByRole("button", { name: "List" });
    expect(boardToggle).toHaveAttribute("aria-pressed", "true");
    expect(listToggle).toHaveAttribute("aria-pressed", "false");

    fireEvent.click(listToggle);
    expect(listToggle).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByTestId("location")).toHaveTextContent(
      "/t/tenant-northstar/dashboard?view=list",
    );

    const table = screen.getByRole("table", { name: "Work Items list" });
    expect(within(table).getByText("#12")).toBeVisible();
    expect(within(table).getByText("#18")).toBeVisible();
    expect(within(table).getByText("Urgent")).toBeVisible();
    expect(within(table).getByText("Agent running")).toBeVisible();
    expect(within(table).getByRole("link", { name: "#all" })).toHaveAttribute(
      "href",
      "/t/tenant-northstar/rooms/room-all/chat",
    );

    // Selection works in List view too.
    fireEvent.click(
      within(table).getByRole("checkbox", {
        name: translate(vm.selectItem, { title: "Fix release script" }),
      }),
    );
    expect(screen.getByText("1 selected")).toBeVisible();

    // Switching back to Board removes ?view=list.
    fireEvent.click(boardToggle);
    expect(screen.getByTestId("location")).toHaveTextContent(
      "/t/tenant-northstar/dashboard",
    );
    expect(screen.queryByRole("table", { name: "Work Items list" })).toBeNull();
  });

  it("transitions an issue across columns via drag-and-drop and shows an alert on failure", async () => {
    const runtime = createTestTeamHubRuntime();
    const human = runtime.seed.identity.actors[0]!;
    const todoItem = makeItem(human, {
      id: "workitem-drag",
      number: 21,
      state: "open",
      title: "Drag me across columns",
      version: 2,
    });
    const managedTask = makeItem(human, {
      id: "workitem-managed",
      kind: "task",
      number: 22,
      state: "in_progress",
      task_execution: {
        control_revision: 1,
        control_settled_revision: 1,
        desired_control: "run",
        execution_revision: 1,
        execution_updated_at: "2026-07-30T01:00:00Z",
        generation: 1,
        pending_control: false,
        status: "running",
      },
      title: "Managed Agent task",
    });
    runtime.seed.workItems = [todoItem, managedTask];

    const transitionCalls: unknown[] = [];
    let failNextTransition = false;
    runtime.server.on(
      "POST",
      "/v0/work-items/{workItemId}/transitions",
      ({ body, params }) => {
        transitionCalls.push({ body, workItemId: params.workItemId });
        if (failNextTransition) {
          return teamHubErrorResponse(409, "CONFLICT", "Version mismatch.");
        }
        const payload = body as {
          expected_version: number;
          resolution?: TeamHubWorkItem["resolution"];
          state: TeamHubWorkItem["state"];
        };
        const updated: TeamHubWorkItem = {
          ...todoItem,
          resolution: payload.resolution,
          state: payload.state,
          version: payload.expected_version + 1,
        };
        runtime.seed.workItems = [updated, managedTask];
        return updated;
      },
    );

    renderDashboard(runtime);

    const card = await screen.findByRole("link", {
      name: /Drag me across columns/,
    });
    const managedCard = screen.getByRole("link", {
      name: /Managed Agent task/,
    });
    expect(card).toHaveAttribute("draggable", "true");
    expect(managedCard).toHaveAttribute("draggable", "false");

    const inProgressColumn = screen.getByRole("region", {
      name: "In progress",
    });
    const dataTransfer = {
      dropEffect: "none",
      effectAllowed: "none",
      getData: vi.fn((type: string) =>
        type === "application/x-linger-work-item" || type === "text/plain"
          ? "workitem-drag"
          : "",
      ),
      setData: vi.fn(),
    };

    fireEvent.dragStart(card, { dataTransfer });
    fireEvent.dragOver(inProgressColumn, { dataTransfer });
    expect(inProgressColumn).toHaveAttribute("data-drop-target", "true");

    fireEvent.drop(inProgressColumn, { dataTransfer });
    fireEvent.dragEnd(card);

    await waitFor(() => expect(transitionCalls).toHaveLength(1));
    expect(transitionCalls[0]).toEqual({
      body: { expected_version: 2, state: "in_progress" },
      workItemId: "workitem-drag",
    });
    expect(
      await within(inProgressColumn).findByText("Drag me across columns"),
    ).toBeVisible();

    // Failed drag-and-drop rolls back and surfaces an inline error alert.
    failNextTransition = true;
    const movedCard = within(inProgressColumn).getByRole("link", {
      name: /Drag me across columns/,
    });
    const doneColumn = screen.getByRole("region", { name: "Done" });
    fireEvent.dragStart(movedCard, { dataTransfer });
    fireEvent.dragOver(doneColumn, { dataTransfer });
    fireEvent.drop(doneColumn, { dataTransfer });
    fireEvent.dragEnd(movedCard);

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Version mismatch.",
    );
    expect(
      within(inProgressColumn).getByText("Drag me across columns"),
    ).toBeVisible();
  });

  it("edits Title, Description, Status, and Priority inline inside WorkItemDetailDrawer", async () => {
    const runtime = createTestTeamHubRuntime();
    const human = runtime.seed.identity.actors[0]!;
    let current = makeItem(human, {
      description: "Old details",
      id: "workitem-inline",
      number: 33,
      priority: "low",
      state: "open",
      title: "Original title",
      version: 1,
    });
    runtime.seed.workItems = [current];

    const patchBodies: unknown[] = [];
    const transitionBodies: unknown[] = [];
    runtime.server
      .on("PATCH", "/v0/work-items/{workItemId}", ({ body }) => {
        patchBodies.push(body);
        const payload = body as {
          description?: string;
          expected_version: number;
          priority?: TeamHubWorkItem["priority"];
          title?: string;
        };
        current = {
          ...current,
          description: payload.description ?? current.description,
          priority: payload.priority ?? current.priority,
          title: payload.title ?? current.title,
          version: payload.expected_version + 1,
        };
        runtime.seed.workItems = [current];
        return current;
      })
      .on("POST", "/v0/work-items/{workItemId}/transitions", ({ body }) => {
        transitionBodies.push(body);
        const payload = body as {
          expected_version: number;
          resolution?: TeamHubWorkItem["resolution"];
          state: TeamHubWorkItem["state"];
        };
        current = {
          ...current,
          resolution: payload.resolution,
          state: payload.state,
          version: payload.expected_version + 1,
        };
        runtime.seed.workItems = [current];
        return current;
      });

    renderDashboard(runtime, "/t/tenant-northstar/dashboard/workitem-inline");

    const detail = await screen.findByRole("complementary", {
      name: "Work Item details",
    });
    fireEvent.click(
      within(detail).getByRole("button", { name: "Edit Work Item" }),
    );

    // Pressing Escape while editing cancels editing without closing the drawer.
    fireEvent.keyDown(window, { key: "Escape" });
    expect(
      screen.getByRole("complementary", { name: "Work Item details" }),
    ).toBeVisible();
    expect(
      within(detail).getByRole("button", { name: "Edit Work Item" }),
    ).toBeVisible();

    // Open editor again and save Title, Description, Status, and Priority together.
    fireEvent.click(
      within(detail).getByRole("button", { name: "Edit Work Item" }),
    );
    fireEvent.change(within(detail).getByLabelText("Title"), {
      target: { value: "Refined title" },
    });
    fireEvent.change(within(detail).getByLabelText("Description"), {
      target: { value: "Updated details from drawer." },
    });
    fireEvent.click(within(detail).getByLabelText("Status"));
    fireEvent.click(await screen.findByRole("option", { name: "In progress" }));
    fireEvent.click(within(detail).getByLabelText("Priority"));
    fireEvent.click(await screen.findByRole("option", { name: "High" }));

    fireEvent.click(within(detail).getByRole("button", { name: "Save" }));

    await waitFor(() =>
      expect(
        within(detail).getByRole("heading", { name: "Refined title" }),
      ).toBeVisible(),
    );
    expect(
      within(detail).getByText("Updated details from drawer."),
    ).toBeVisible();
    expect(patchBodies).toEqual([
      {
        description: "Updated details from drawer.",
        expected_version: 1,
        priority: "high",
        title: "Refined title",
      },
    ]);
    // Transition runs with the version incremented by the PATCH call.
    expect(transitionBodies).toEqual([
      {
        expected_version: 2,
        state: "in_progress",
      },
    ]);
  });

  it("preserves unsaved drafts across background version bumps, confirms Escape discard, and surfaces transition failures after PATCH", async () => {
    const runtime = createTestTeamHubRuntime();
    const human = runtime.seed.identity.actors[0]!;
    let current = makeItem(human, {
      description: "Initial notes",
      id: "workitem-draft",
      number: 41,
      priority: "medium",
      state: "open",
      title: "Draft resilience",
      version: 1,
    });
    runtime.seed.workItems = [current];

    let failTransition = true;
    const patchVersions: number[] = [];
    runtime.server
      .on("GET", "/v0/work-items/{workItemId}", () => current)
      .on("PATCH", "/v0/work-items/{workItemId}", ({ body }) => {
        const payload = body as {
          description?: string;
          expected_version: number;
          priority?: TeamHubWorkItem["priority"];
          title?: string;
        };
        patchVersions.push(payload.expected_version);
        current = {
          ...current,
          description: payload.description ?? current.description,
          priority: payload.priority ?? current.priority,
          title: payload.title ?? current.title,
          version: payload.expected_version + 1,
        };
        runtime.seed.workItems = [current];
        return current;
      })
      .on("POST", "/v0/work-items/{workItemId}/transitions", ({ body }) => {
        if (failTransition) {
          return teamHubErrorResponse(
            422,
            "INVALID_TRANSITION",
            "Cannot move this item right now.",
          );
        }
        const payload = body as {
          expected_version: number;
          state: TeamHubWorkItem["state"];
        };
        current = {
          ...current,
          state: payload.state,
          version: payload.expected_version + 1,
        };
        runtime.seed.workItems = [current];
        return current;
      });

    const { queryClient } = renderDashboard(
      runtime,
      "/t/tenant-northstar/dashboard/workitem-draft",
    );

    const detail = await screen.findByRole("complementary", {
      name: "Work Item details",
    });
    fireEvent.click(
      within(detail).getByRole("button", { name: "Edit Work Item" }),
    );
    const descriptionInput = within(detail).getByLabelText("Description");
    fireEvent.change(descriptionInput, {
      target: { value: "Long carefully written draft." },
    });

    // Simulate a background collaborator update incrementing item.version.
    current = {
      ...current,
      description: "Remote edit",
      version: 2,
    };
    runtime.seed.workItems = [current];
    await queryClient.invalidateQueries({
      queryKey: ["teamhub", "tenant-northstar", "work-items"],
    });

    // The draft survives the version bump and surfaces the concurrent-change banner.
    expect(
      await within(detail).findByText(translate(vm.concurrentUpdateNotice)),
    ).toBeVisible();
    expect(descriptionInput).toHaveValue("Long carefully written draft.");

    // Escape while dirty opens a discard confirmation dialog instead of wiping edits.
    fireEvent.keyDown(window, { key: "Escape" });
    const discardDialog = await screen.findByRole("dialog", {
      name: "Discard unsaved work?",
    });
    fireEvent.click(
      within(discardDialog).getByRole("button", { name: "Continue editing" }),
    );
    expect(within(detail).getByLabelText("Description")).toHaveValue(
      "Long carefully written draft.",
    );

    // Choose a new status and save over the latest version: PATCH succeeds (v2 -> v3),
    // transition fails — the form MUST stay mounted and show the transition error!
    fireEvent.click(within(detail).getByLabelText("Status"));
    fireEvent.click(await screen.findByRole("option", { name: "In progress" }));
    fireEvent.click(
      within(detail).getByRole("button", {
        name: translate(vm.saveOverLatest),
      }),
    );

    expect(await within(detail).findByRole("alert")).toHaveTextContent(
      "Cannot move this item right now.",
    );
    expect(patchVersions).toEqual([2]);
    // Metadata already succeeded and synced into baseline; retrying runs transition only.
    failTransition = false;
    fireEvent.click(within(detail).getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(
        within(detail).getByText("Long carefully written draft."),
      ).toBeVisible(),
    );
    expect(patchVersions).toEqual([2]);
  });

  it("supports assignee editing, archiving, and mutual exclusion with WorkItemPeek in WorkItemDetailDrawer", async () => {
    const runtime = createTestTeamHubRuntime();
    const human = runtime.seed.identity.actors[0]!;
    let firstItem = makeItem(human, {
      id: "workitem-first",
      number: 51,
      origin_room_id: "room-all",
      title: "Newly created issue",
      version: 1,
    });
    const secondItem = makeItem(human, {
      id: "workitem-second",
      number: 52,
      origin_room_id: "room-all",
      title: "Second board card",
      version: 1,
    });
    runtime.seed.workItems = [firstItem, secondItem];

    runtime.server
      .on(
        "PUT",
        "/v0/work-items/{workItemId}/assignments/{actorId}",
        ({ params }) => {
          const actor =
            runtime.seed.actors.find(
              (candidate) => candidate.id === params.actorId,
            ) ?? human;
          firstItem = {
            ...firstItem,
            assignees: [
              {
                actor,
                assigned_at: "2026-07-31T00:00:00Z",
                assigned_by: human,
              },
            ],
            version: firstItem.version + 1,
          };
          runtime.seed.workItems = runtime.seed.workItems.map((entry) =>
            entry.id === params.workItemId ? firstItem : entry,
          );
          return firstItem;
        },
      )
      .on("POST", "/v0/work-items/{workItemId}/archive", ({ params }) => {
        firstItem = {
          ...firstItem,
          archived_at: "2026-07-31T01:00:00Z",
          version: firstItem.version + 1,
        };
        runtime.seed.workItems = runtime.seed.workItems.map((entry) =>
          entry.id === params.workItemId ? firstItem : entry,
        );
        return firstItem;
      });

    renderDashboard(runtime, "/t/tenant-northstar/dashboard/workitem-first");

    const detail = await screen.findByRole("complementary", {
      name: "Work Item details",
    });
    // Interactive assignee & archive controls are available right in the drawer.
    fireEvent.click(
      within(detail).getByRole("button", { name: "Assign to me" }),
    );
    expect(
      await within(detail).findByRole("button", { name: "Unassign me" }),
    ).toBeVisible();
    expect(
      within(detail).getByRole("button", { name: "Archive" }),
    ).toBeVisible();
    expect(
      within(detail).getByRole("region", { name: "Timeline" }),
    ).toBeVisible();

    // Clicking another board card opens Peek and closes the drawer (mutual exclusion).
    fireEvent.click(screen.getByRole("link", { name: /Second board card/ }));
    const peekDialog = await screen.findByRole("dialog", {
      name: "Second board card",
    });
    expect(peekDialog).toBeVisible();
    expect(
      screen.queryByRole("complementary", { name: "Work Item details" }),
    ).toBeNull();
    // Peek also exposes Origin Room link for parity with the drawer.
    expect(
      within(peekDialog).getByRole("link", { name: "#all" }),
    ).toBeVisible();
  });

  it("renders a dedicated Waiting column with drag-and-drop transitions and Waiting status filter", async () => {
    const runtime = createTestTeamHubRuntime();
    const human = runtime.seed.identity.actors[0]!;
    const todoItem = makeItem(human, {
      id: "workitem-todo-1",
      number: 61,
      state: "open",
      title: "Start deployment audit",
      version: 1,
    });
    const waitingItem = makeItem(human, {
      id: "workitem-waiting-1",
      number: 62,
      state: "waiting",
      title: "Wait for security review",
      version: 2,
      wait_reason: "Pending external security sign-off",
      wake_source: "github:pr#402",
    });
    runtime.seed.workItems = [todoItem, waitingItem];

    const transitionCalls: unknown[] = [];
    runtime.server.on(
      "POST",
      "/v0/work-items/{workItemId}/transitions",
      ({ body, params }) => {
        transitionCalls.push({ body, workItemId: params.workItemId });
        const payload = body as {
          expected_version: number;
          state: TeamHubWorkItem["state"];
        };
        const updated = {
          ...todoItem,
          state: payload.state,
          version: payload.expected_version + 1,
        };
        runtime.seed.workItems = [updated, waitingItem];
        return updated;
      },
    );

    renderDashboard(runtime);

    // Waiting item renders in the dedicated Waiting column, not buried in In progress.
    const waitingColumn = await screen.findByRole("region", {
      name: "Waiting",
    });
    const inProgressColumn = screen.getByRole("region", {
      name: "In progress",
    });
    expect(
      within(waitingColumn).getByText("Wait for security review"),
    ).toBeVisible();
    expect(
      within(waitingColumn).getByText("Pending external security sign-off"),
    ).toBeVisible();
    expect(
      within(inProgressColumn).queryByText("Wait for security review"),
    ).toBeNull();

    // Dragging a Todo item onto Waiting transitions state to "waiting".
    const todoCard = screen.getByRole("link", {
      name: /Start deployment audit/,
    });
    const dataTransfer = {
      dropEffect: "none",
      effectAllowed: "none",
      getData: vi.fn((type: string) =>
        type === "application/x-linger-work-item" || type === "text/plain"
          ? "workitem-todo-1"
          : "",
      ),
      setData: vi.fn(),
    };
    fireEvent.dragStart(todoCard, { dataTransfer });
    fireEvent.dragOver(waitingColumn, { dataTransfer });
    fireEvent.drop(waitingColumn, { dataTransfer });
    fireEvent.dragEnd(todoCard);

    await waitFor(() => expect(transitionCalls).toHaveLength(1));
    expect(transitionCalls[0]).toEqual({
      body: { expected_version: 1, state: "waiting" },
      workItemId: "workitem-todo-1",
    });

    // Filtering by Status = Waiting narrows to waiting items and syncs URL.
    const filterGroup = screen.getByRole("group", {
      name: "Work Item filters",
    });
    fireEvent.click(within(filterGroup).getByLabelText("Status"));
    fireEvent.click(await screen.findByRole("option", { name: "Waiting" }));
    expect(screen.getByTestId("location")).toHaveTextContent("state=waiting");

    // List view also displays the Waiting status badge.
    fireEvent.click(screen.getByRole("button", { name: "List" }));
    const table = screen.getByRole("table", { name: "Work Items list" });
    expect(within(table).getAllByText("Waiting").length).toBeGreaterThan(0);
  });

  it("renders localized ExternalLinkChips and wake source in WorkItemDetailDrawer and edits wait_reason, wake_source, and external_links", async () => {
    const runtime = createTestTeamHubRuntime();
    const human = runtime.seed.identity.actors[0]!;
    let current = makeItem(human, {
      description: "Track blocked rollout",
      external_links: [
        {
          kind: "herdr_terminal",
          label: "db-migrate",
          ref: "comp-1/term-1",
          status: "blocked",
        },
        {
          kind: "pr",
          label: "PR #402",
          ref: "oldwinter/linger#402",
          status: "checks_pending",
          url: "https://github.com/oldwinter/linger/pull/402",
        },
      ],
      id: "workitem-waiting-edit",
      number: 70,
      priority: "high",
      state: "in_progress",
      title: "Rollout database migration",
      version: 1,
    });
    runtime.seed.workItems = [current];

    const patchBodies: unknown[] = [];
    const transitionBodies: unknown[] = [];
    runtime.server
      .on("GET", "/v0/work-items/{workItemId}", () => current)
      .on("PATCH", "/v0/work-items/{workItemId}", ({ body }) => {
        patchBodies.push(body);
        const payload = body as {
          description?: string;
          expected_version: number;
          external_links?: TeamHubWorkItem["external_links"];
          priority?: TeamHubWorkItem["priority"];
          title?: string;
          wait_reason?: string;
          wake_source?: string;
        };
        current = {
          ...current,
          description: payload.description ?? current.description,
          external_links: payload.external_links ?? current.external_links,
          priority: payload.priority ?? current.priority,
          title: payload.title ?? current.title,
          version: payload.expected_version + 1,
          wait_reason:
            payload.wait_reason !== undefined
              ? payload.wait_reason || undefined
              : current.wait_reason,
          wake_source:
            payload.wake_source !== undefined
              ? payload.wake_source || undefined
              : current.wake_source,
        };
        runtime.seed.workItems = [current];
        return current;
      })
      .on("POST", "/v0/work-items/{workItemId}/transitions", ({ body }) => {
        transitionBodies.push(body);
        const payload = body as {
          expected_version: number;
          state: TeamHubWorkItem["state"];
          wait_reason?: string;
          wake_source?: string;
        };
        current = {
          ...current,
          state: payload.state,
          version: payload.expected_version + 1,
          wait_reason:
            payload.state === "waiting" ? payload.wait_reason : undefined,
          wake_source:
            payload.state === "waiting" ? payload.wake_source : undefined,
        };
        runtime.seed.workItems = [current];
        return current;
      });

    renderDashboard(
      runtime,
      "/t/tenant-northstar/dashboard/workitem-waiting-edit",
    );

    const detail = await screen.findByRole("complementary", {
      name: "Work Item details",
    });

    // Shared localized ExternalLinkChips render localized kinds/statuses, never raw HERDR_TERMINAL or checks_pending.
    expect(within(detail).getByText("Terminal")).toBeVisible();
    expect(within(detail).getByText("Blocked")).toBeVisible();
    expect(within(detail).getByText("Checks pending")).toBeVisible();
    expect(within(detail).queryByText(/herdr_terminal/i)).toBeNull();
    expect(within(detail).queryByText("checks_pending")).toBeNull();
    expect(
      within(detail).getByRole("link", { name: /PR #402/ }),
    ).toHaveAttribute("href", "https://github.com/oldwinter/linger/pull/402");

    // Transition to Waiting with wait_reason, wake_source, and a newly added external link.
    fireEvent.click(
      within(detail).getByRole("button", { name: "Edit Work Item" }),
    );
    fireEvent.click(within(detail).getByLabelText("Status"));
    fireEvent.click(await screen.findByRole("option", { name: "Waiting" }));

    fireEvent.change(within(detail).getByLabelText("Wait reason"), {
      target: { value: "Waiting for GitHub checks" },
    });
    fireEvent.change(within(detail).getByLabelText("Wake source"), {
      target: { value: "github:pr#402" },
    });

    fireEvent.click(within(detail).getByRole("button", { name: "Add link" }));
    const labelInputs = within(detail).getAllByLabelText("Label");
    const urlInputs = within(detail).getAllByLabelText("URL (optional)");
    fireEvent.change(labelInputs[labelInputs.length - 1]!, {
      target: { value: "Release checklist" },
    });
    fireEvent.change(urlInputs[urlInputs.length - 1]!, {
      target: { value: "https://example.com/checklist" },
    });

    fireEvent.click(within(detail).getByRole("button", { name: "Save" }));

    await waitFor(() =>
      expect(within(detail).getByText("GitHub · PR #402")).toBeVisible(),
    );
    expect(within(detail).getByText("Waiting for GitHub checks")).toBeVisible();
    expect(
      within(detail).getByRole("link", { name: /Release checklist/ }),
    ).toHaveAttribute("href", "https://example.com/checklist");

    // PATCH updates external_links first; transition enters waiting with wait_reason + wake_source.
    expect(patchBodies).toHaveLength(1);
    expect(patchBodies[0]).toMatchObject({
      expected_version: 1,
      external_links: expect.arrayContaining([
        expect.objectContaining({
          kind: "url",
          label: "Release checklist",
          url: "https://example.com/checklist",
        }),
      ]),
    });
    expect(transitionBodies).toEqual([
      {
        expected_version: 2,
        state: "waiting",
        wait_reason: "Waiting for GitHub checks",
        wake_source: "github:pr#402",
      },
    ]);

    // While already waiting, editing wait_reason and wake_source patches them directly.
    fireEvent.click(
      within(detail).getByRole("button", { name: "Edit Work Item" }),
    );
    fireEvent.change(within(detail).getByLabelText("Wait reason"), {
      target: { value: "Waiting for quota window" },
    });
    fireEvent.change(within(detail).getByLabelText("Wake source"), {
      target: { value: "quota_reset" },
    });
    fireEvent.click(within(detail).getByRole("button", { name: "Save" }));

    await waitFor(() =>
      expect(within(detail).getByText("Quota reset")).toBeVisible(),
    );
    expect(patchBodies).toHaveLength(2);
    expect(patchBodies[1]).toEqual({
      expected_version: 3,
      wait_reason: "Waiting for quota window",
      wake_source: "quota_reset",
    });
  });
});
