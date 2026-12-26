import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { Suspense } from "react";
import { MemoryRouter, Route, Routes } from "react-router";
import { describe, expect, it } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubWorkItem } from "@/features/teamhub/teamhub-types";
import { translate } from "@/i18n/language";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { WorkItemsPage } from "./work-items-page";
import { workItemsMessages as m } from "./work-items.messages";

const COMMENTS_PATH = "/v0/work-items/{workItemId}/comments";
const TIMELINE_PATH = "/v0/work-items/{workItemId}/timeline";
const TRANSITION_PATH = "/v0/work-items/{workItemId}/transitions";

function makeWorkItem(
  actor: TeamHubWorkItem["created_by"],
  override: Partial<TeamHubWorkItem> = {},
): TeamHubWorkItem {
  return {
    assignees: [],
    created_at: "2026-07-30T00:00:00Z",
    created_by: actor,
    description: "Email login returns 500.",
    explicit_access_grants: [],
    id: "workitem-login",
    kind: "issue",
    number: 42,
    priority: "high",
    referenced_actors: [],
    state: "open",
    tenant_id: "tenant-northstar",
    title: "Fix login failure",
    updated_at: "2026-07-30T00:00:00Z",
    updated_by: actor,
    version: 1,
    ...override,
  };
}

describe("Work Item peek close guard and hierarchy (#924)", () => {
  it("renders hierarchy and deliverables in peek and handles WORK_ITEM_HAS_OPEN_WORK close guard with force close", async () => {
    const runtime = createTestTeamHubRuntime();
    const human = runtime.seed.identity.actors[0]!;
    const child = makeWorkItem(human, {
      id: "workitem-child-78",
      number: 78,
      state: "in_progress",
      title: "Verify child task",
    });
    const parent = makeWorkItem(human, {
      child_work_items: [
        {
          id: child.id,
          number: child.number,
          state: "in_progress",
          title: child.title,
        },
        {
          id: "workitem-child-79",
          number: 79,
          resolution: "completed",
          state: "resolved",
          title: "Prepare test fixture",
        },
      ],
      deliverables: [
        {
          kind: "pr",
          label: "PR #924",
          ref: "https://github.com/oldwinter/linger/pull/924",
          summary: "Work Item close guard and hierarchy UI",
        },
      ],
      id: "workitem-parent-77",
      number: 77,
      parent_work_item: {
        id: "workitem-epic-1",
        number: 1,
        state: "in_progress",
        title: "Wave 51 milestone",
      },
      state: "in_progress",
      title: "Coordinate Wave 51",
    });
    runtime.seed.workItems = [parent, child];

    const transitionPayloads: Array<{
      force?: boolean;
      force_reason?: string;
      resolution?: string;
      state: string;
    }> = [];
    runtime.server
      .on("GET", COMMENTS_PATH, () => ({
        items: [],
        page: { has_more: false },
      }))
      .on("GET", TIMELINE_PATH, () => ({
        items: [],
        page: { has_more: false },
      }))
      .on("POST", TRANSITION_PATH, ({ body }) => {
        const payload = body as {
          force?: boolean;
          force_reason?: string;
          resolution?: TeamHubWorkItem["resolution"];
          state: TeamHubWorkItem["state"];
        };
        transitionPayloads.push(payload);
        if (payload.state === "resolved" && !payload.force) {
          return new Response(
            JSON.stringify({
              error: {
                code: "WORK_ITEM_HAS_OPEN_WORK",
                details: [
                  {
                    code: "pending_decision",
                    field: "decisions",
                    reason: "dec-peek-1",
                  },
                  {
                    code: "open_child_work_item",
                    field: "children",
                    reason:
                      "#78 Verify child task [in_progress] (workitem-child-78)",
                  },
                ],
                message: "work item has open work blocking close",
                request_id: "req-peek-guard",
              },
            }),
            {
              headers: { "Content-Type": "application/json" },
              status: 409,
            },
          );
        }
        const updated: TeamHubWorkItem = {
          ...parent,
          resolution: payload.resolution ?? "completed",
          state: payload.state,
          version: parent.version + 1,
        };
        runtime.seed.workItems = [updated, child];
        return updated;
      });

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter
            initialEntries={["/t/tenant-northstar/dashboard?view=board"]}
          >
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
            </Suspense>
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    fireEvent.click(
      await screen.findByRole("link", { name: "Coordinate Wave 51" }),
    );
    const dialog = await screen.findByRole("dialog", {
      name: "Coordinate Wave 51",
    });

    const hierarchy = within(dialog).getByTestId(
      "agent-task-hierarchy-section",
    );
    expect(within(hierarchy).getByText("Wave 51 milestone")).toBeVisible();
    expect(within(hierarchy).getByText("1 / 2 done")).toBeVisible();
    expect(within(hierarchy).getByText("Verify child task")).toBeVisible();

    const deliverables = within(dialog).getByTestId(
      "agent-task-deliverables-section",
    );
    expect(
      within(deliverables).getByRole("link", { name: /PR #924/ }),
    ).toHaveAttribute("href", "https://github.com/oldwinter/linger/pull/924");

    fireEvent.click(
      within(dialog).getByRole("button", { name: translate(m.actionResolve) }),
    );
    const banner = await within(dialog).findByTestId("close-guard-banner");
    expect(banner).toHaveTextContent("Open work is blocking close");
    expect(banner).toHaveTextContent("Pending decision (dec-peek-1)");
    expect(banner).toHaveTextContent("#78 Verify child task");

    fireEvent.click(
      within(banner).getByRole("button", { name: "Force close with reason" }),
    );
    fireEvent.change(within(banner).getByLabelText("Force close reason"), {
      target: { value: "Merged and verified manually" },
    });
    fireEvent.click(
      within(banner).getByRole("button", { name: "Confirm force close" }),
    );

    await waitFor(() =>
      expect(transitionPayloads).toContainEqual(
        expect.objectContaining({
          force: true,
          force_reason: "Merged and verified manually",
          resolution: "completed",
          state: "resolved",
        }),
      ),
    );
    await waitFor(() =>
      expect(within(dialog).queryByTestId("close-guard-banner")).toBeNull(),
    );
  });

  it("keeps board mounted on last active item drag 409, uses accessible confirm text token, and locks synchronous double-click force close (#1157)", async () => {
    const runtime = createTestTeamHubRuntime();
    const human = runtime.seed.identity.actors[0]!;
    const soloItem = makeWorkItem(human, {
      id: "workitem-solo-1157",
      number: 115,
      state: "in_progress",
      title: "Solo active task",
      version: 2,
    });
    runtime.seed.workItems = [soloItem];

    let rejectNormalClose!: (response: Response) => void;
    let resolveForceClose!: (item: TeamHubWorkItem) => void;
    const forcePayloads: Array<{
      expected_version?: number;
      force?: boolean;
      force_reason?: string;
    }> = [];

    runtime.server.on("POST", TRANSITION_PATH, ({ body }) => {
      const payload = body as {
        expected_version?: number;
        force?: boolean;
        force_reason?: string;
        resolution?: TeamHubWorkItem["resolution"];
        state: TeamHubWorkItem["state"];
      };
      if (payload.force) {
        forcePayloads.push(payload);
        return new Promise<TeamHubWorkItem>((resolve) => {
          resolveForceClose = resolve;
        });
      }
      return new Promise<Response>((resolve) => {
        rejectNormalClose = resolve;
      });
    });

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter
            initialEntries={["/t/tenant-northstar/dashboard?view=board"]}
          >
            <Suspense fallback={null}>
              <Routes>
                <Route
                  element={<WorkItemsPage />}
                  path="/t/:tenantId/dashboard"
                />
              </Routes>
            </Suspense>
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const card = await screen.findByRole("link", { name: "Solo active task" });
    fireEvent.dragStart(card);
    const doneDropZone = await screen.findByRole("region", { name: "Done" });
    fireEvent.drop(doneDropZone);

    // Wait for the mutation to enter flight; board must stay mounted rather than
    // unmounting into the empty-state screen while 409 is still pending.
    await waitFor(() => expect(rejectNormalClose).toBeTypeOf("function"));
    expect(screen.queryByText("No active items")).toBeNull();

    rejectNormalClose(
      new Response(
        JSON.stringify({
          error: {
            code: "WORK_ITEM_HAS_OPEN_WORK",
            details: [
              {
                code: "pending_decision",
                field: "decisions",
                reason: "dec-solo-1",
              },
            ],
            message: "work item has open work blocking close",
            request_id: "req-board-guard",
          },
        }),
        {
          headers: { "Content-Type": "application/json" },
          status: 409,
        },
      ),
    );

    const banner = await screen.findByTestId("close-guard-banner");
    expect(banner).toHaveTextContent("Pending decision (dec-solo-1)");
    expect(
      screen.getByRole("link", { name: "Solo active task" }),
    ).toBeVisible();

    fireEvent.click(
      within(banner).getByRole("button", { name: "Force close with reason" }),
    );
    fireEvent.change(within(banner).getByLabelText("Force close reason"), {
      target: { value: "Verified manually" },
    });

    const confirmButton = within(banner).getByRole("button", {
      name: "Confirm force close",
    });
    expect(confirmButton).toHaveClass("text-destructive-foreground");
    expect(confirmButton).not.toHaveClass("text-white");

    // Two synchronous clicks before React re-renders must issue only one force:true request.
    fireEvent.click(confirmButton);
    fireEvent.click(confirmButton);

    await waitFor(() => expect(forcePayloads).toHaveLength(1));
    expect(forcePayloads[0]).toEqual(
      expect.objectContaining({
        expected_version: 2,
        force: true,
        force_reason: "Verified manually",
      }),
    );

    const resolvedItem: TeamHubWorkItem = {
      ...soloItem,
      resolution: "completed",
      state: "resolved",
      version: 3,
    };
    runtime.seed.workItems = [resolvedItem];
    resolveForceClose(resolvedItem);

    await waitFor(() =>
      expect(screen.queryByTestId("close-guard-banner")).toBeNull(),
    );
  });

  it("collapses the force-close reason form on Escape inside WorkItemPeek before closing Peek (#1157)", async () => {
    const runtime = createTestTeamHubRuntime();
    const human = runtime.seed.identity.actors[0]!;
    const item = makeWorkItem(human, {
      id: "workitem-peek-esc",
      number: 116,
      state: "in_progress",
      title: "Peek Escape guard task",
    });
    runtime.seed.workItems = [item];

    runtime.server
      .on("GET", COMMENTS_PATH, () => ({
        items: [],
        page: { has_more: false },
      }))
      .on("GET", TIMELINE_PATH, () => ({
        items: [],
        page: { has_more: false },
      }))
      .on(
        "POST",
        TRANSITION_PATH,
        () =>
          new Response(
            JSON.stringify({
              error: {
                code: "WORK_ITEM_HAS_OPEN_WORK",
                details: [
                  {
                    code: "pending_decision",
                    field: "decisions",
                    reason: "dec-esc-1",
                  },
                ],
                message: "work item has open work blocking close",
                request_id: "req-esc-guard",
              },
            }),
            {
              headers: { "Content-Type": "application/json" },
              status: 409,
            },
          ),
      );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter
            initialEntries={["/t/tenant-northstar/dashboard?view=board"]}
          >
            <Suspense fallback={null}>
              <Routes>
                <Route
                  element={<WorkItemsPage />}
                  path="/t/:tenantId/dashboard"
                />
              </Routes>
            </Suspense>
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    fireEvent.click(
      await screen.findByRole("link", { name: "Peek Escape guard task" }),
    );
    const dialog = await screen.findByRole("dialog", {
      name: "Peek Escape guard task",
    });

    fireEvent.click(
      within(dialog).getByRole("button", { name: translate(m.actionResolve) }),
    );
    const banner = await within(dialog).findByTestId("close-guard-banner");
    fireEvent.click(
      within(banner).getByRole("button", { name: "Force close with reason" }),
    );
    const reasonField = within(banner).getByLabelText("Force close reason");
    fireEvent.change(reasonField, { target: { value: "Draft reason" } });

    // First Escape collapses the force-close form without closing Peek or banner.
    fireEvent.keyDown(reasonField, { key: "Escape" });
    expect(within(banner).queryByLabelText("Force close reason")).toBeNull();
    expect(
      screen.getByRole("dialog", { name: "Peek Escape guard task" }),
    ).toBeVisible();
    expect(within(dialog).getByTestId("close-guard-banner")).toBeVisible();

    // Dialog cancel while banner is visible dismisses the banner before closing Peek.
    fireEvent(dialog, new Event("cancel", { cancelable: true }));
    expect(within(dialog).queryByTestId("close-guard-banner")).toBeNull();
    expect(
      screen.getByRole("dialog", { name: "Peek Escape guard task" }),
    ).toBeVisible();
  });
});
