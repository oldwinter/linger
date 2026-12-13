import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { Suspense } from "react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, describe, expect, it } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubWorkItem } from "@/features/teamhub/teamhub-types";
import { translate } from "@/i18n/language";
import {
  createTestTeamHubRuntime,
  type TestTeamHubRuntime,
} from "@/test/teamhub-test-runtime";

import { workItemsMessages as m } from "./work-items.messages";
import { WorkItemsPage } from "./work-items-page";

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

function renderDashboard(runtime: TestTeamHubRuntime, initialEntry: string) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={queryClient}>
      <TeamHubRuntimeProvider runtime={runtime}>
        <MemoryRouter initialEntries={[initialEntry]}>
          <Suspense fallback={<p>Loading...</p>}>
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
}

afterEach(() => {
  cleanup();
});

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
    runtime.server
      .on("GET", COMMENTS_PATH, () => ({
        items: [],
        page: { has_more: false },
      }))
      .on("GET", TIMELINE_PATH, () => ({
        items: [],
        page: { has_more: false },
      }));

    const transitionPayloads: Array<{
      force?: boolean;
      force_reason?: string;
      resolution?: string;
      state: string;
    }> = [];
    runtime.server.on("POST", TRANSITION_PATH, ({ body }) => {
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

    renderDashboard(runtime, "/t/tenant-northstar/dashboard?view=board");
    fireEvent.click(
      await screen.findByRole("link", { name: /Coordinate Wave 51/ }),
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
});
