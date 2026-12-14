import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";
import { dayKey } from "@/lib/date-format";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import {
  teamHubErrorResponse,
  type TestRouteHandler,
} from "@/test/teamhub-test-server";
import { CoreModulesProvider } from "@/features/core-modules/core-modules-context";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubWorkItem } from "@/features/teamhub/teamhub-types";

import { updateFailureMessage } from "./work-item-failure";
import { workItemActivityText } from "./work-item-story";
import { WorkItemStoryPage } from "./work-item-story-page";

describe("WorkItemStoryPage", () => {
  afterEach(() => {
    resetLanguageForTest();
  });
  it("shows the description, the story, and the room doing the work", async () => {
    const runtime = createTestTeamHubRuntime();
    const human = runtime.seed.identity.actors[0]!;
    const item: TeamHubWorkItem = {
      assignees: [],
      created_at: "2026-11-14T01:00:00Z",
      created_by: human,
      description: "Email login returns 500.",
      explicit_access_grants: [],
      id: "workitem-login",
      kind: "issue",
      mandate: {
        event_external_id: "evt-1",
        event_source: "gmail",
        guideline_version: 1,
        owner_actor_id: human.id,
        recorded_at: "2026-11-14T01:00:00Z",
        revoked: false,
        rule_id: "pr_0000000000000000000000000000000a",
        rule_text: "Client replies → remind directly",
        strength: "create_and_delegate",
      },
      number: 42,
      priority: "high",
      referenced_actors: [],
      state: "in_progress",
      tenant_id: "tenant-northstar",
      title: "Fix login failure",
      updated_at: "2026-11-14T02:00:00Z",
      updated_by: human,
      version: 2,
      work_room_id: "room-login",
    };
    runtime.seed.workItems = [item];
    runtime.server.on("GET", "/v0/work-items/{workItemId}/timeline", () => ({
      items: [
        {
          activity: {
            actor: human,
            details: {},
            id: "act_created",
            kind: "created",
            occurred_at: "2026-11-14T01:00:00Z",
            work_item_id: item.id,
          },
          type: "activity",
        },
        {
          comment: {
            author: human,
            body: "The login is still broken.",
            created_at: "2026-11-14T01:30:00Z",
            id: "comment_1",
            segments: [{ content: "The login is still broken.", type: "text" }],
            tenant_id: "tenant-northstar",
            updated_at: "2026-11-14T01:30:00Z",
            version: 1,
            work_item_id: item.id,
          },
          type: "comment",
        },
        {
          activity: {
            actor: human,
            details: {},
            id: "act_room",
            kind: "work_room_created",
            occurred_at: "2026-11-14T02:00:00Z",
            room_id: "room-login",
            work_item_id: item.id,
          },
          type: "activity",
        },
      ],
      page: { has_more: false },
    }));
    const router = createMemoryRouter(
      [
        {
          element: <WorkItemStoryPage />,
          path: "/t/:tenantId/work-items/:workItemId",
        },
      ],
      {
        initialEntries: ["/t/tenant-northstar/work-items/workitem-login"],
      },
    );
    render(
      <QueryClientProvider
        client={
          new QueryClient({ defaultOptions: { queries: { retry: false } } })
        }
      >
        <TeamHubRuntimeProvider runtime={runtime}>
          <RouterProvider router={router} />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(
      await screen.findByRole("heading", { name: "Fix login failure" }),
    ).toBeVisible();
    expect(screen.getByText("Email login returns 500.")).toBeVisible();
    expect(
      screen.getByText(/Created and handed off by Another Me/),
    ).toBeVisible();
    expect(
      screen.getByText(`${human.display_name} opened this Work Item.`),
    ).toBeVisible();
    expect(screen.getByText("The login is still broken.")).toBeVisible();
    expect(
      screen.getByText(`${human.display_name} opened a Room for this work.`),
    ).toBeVisible();
    expect(
      screen.getByRole("link", { name: "Open the Room doing this work" }),
    ).toHaveAttribute("href", "/t/tenant-northstar/rooms/room-login/chat");
    expect(
      screen.queryByRole("button", {
        name: /create|edit|archive|assign(?:ment)?|comment|start (?:agent )?run|cancel (?:agent )?run/i,
      }),
    ).toBeNull();
    expect(screen.queryByRole("textbox")).toBeNull();
  });

  it("names the meeting that was underway when the work was opened", async () => {
    const runtime = createTestTeamHubRuntime();
    const human = runtime.seed.identity.actors[0]!;
    const opened = new Date(2026, 10, 14, 10, 18, 0);
    const start = new Date(2026, 10, 14, 10, 0, 0);
    const pad = (value: number) => String(value).padStart(2, "0");
    const path = `Meetings/${start.getFullYear()}/${pad(start.getMonth() + 1)}/${pad(start.getDate())}/Meeting ${pad(start.getHours())}-${pad(start.getMinutes())}-${pad(start.getSeconds())}`;
    runtime.server.on("GET", "/v0/tenants/{tenantId}/memory", () => ({
      items: [
        {
          content: "",
          id: "meeting-planning",
          kind: "meeting",
          meeting: {
            capture_id: "meeting-planning",
            recording_document_id: "audio",
            recording_filename: "room.m4a",
            recording_version_id: "v1",
            started_at: start.toISOString(),
            summary_ready: false,
            transcript_document_id: "transcript",
            transcript_version_id: "v1",
          },
          path,
          summary: "",
          title: path,
          updated_at: start.toISOString(),
        },
      ],
    }));
    runtime.seed.workItems = [
      {
        assignees: [],
        created_at: opened.toISOString(),
        created_by: human,
        description: "Write the follow-up.",
        explicit_access_grants: [],
        id: "workitem-follow-up",
        kind: "issue",
        number: 7,
        priority: "medium",
        referenced_actors: [],
        state: "open",
        tenant_id: "tenant-northstar",
        title: "Send the follow-up",
        updated_at: opened.toISOString(),
        updated_by: human,
        version: 1,
      },
    ];
    runtime.server.on("GET", "/v0/work-items/{workItemId}/timeline", () => ({
      items: [],
      page: { has_more: false },
    }));
    const router = createMemoryRouter(
      [
        {
          element: <WorkItemStoryPage />,
          path: "/t/:tenantId/work-items/:workItemId",
        },
      ],
      {
        initialEntries: ["/t/tenant-northstar/work-items/workitem-follow-up"],
      },
    );
    render(
      <QueryClientProvider
        client={
          new QueryClient({ defaultOptions: { queries: { retry: false } } })
        }
      >
        <TeamHubRuntimeProvider runtime={runtime}>
          <RouterProvider router={router} />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(
      await screen.findByText(
        /Opened 18 minutes into Meeting · Nov 14, 10:00\./,
      ),
    ).toBeVisible();
    expect(
      screen.getByRole("link", { name: "Open that meeting" }),
    ).toHaveAttribute(
      "href",
      "/t/tenant-northstar/library/meetings?entry=meeting-planning",
    );
  });
  it("shows the Pocket note from the day the work was opened", async () => {
    const runtime = createTestTeamHubRuntime();
    const human = runtime.seed.identity.actors[0]!;
    const opened = new Date(2026, 10, 14, 9, 0, 0);
    const day = dayKey(opened);
    runtime.server.on("GET", "/v0/tenants/{tenantId}/me/pocket-notes", () => ({
      items: [
        {
          date: day,
          id: "note-1",
          text: "Call Lisa about the quote.",
          updated_at: opened.toISOString(),
        },
      ],
      page: { has_more: false },
      today: day,
    }));
    runtime.seed.workItems = [
      {
        assignees: [],
        created_at: opened.toISOString(),
        created_by: human,
        description: "Write the follow-up.",
        explicit_access_grants: [],
        id: "workitem-follow-up",
        kind: "issue",
        number: 7,
        priority: "medium",
        referenced_actors: [],
        state: "open",
        tenant_id: "tenant-northstar",
        title: "Send the follow-up",
        updated_at: opened.toISOString(),
        updated_by: human,
        version: 1,
      },
    ];
    runtime.server.on("GET", "/v0/work-items/{workItemId}/timeline", () => ({
      items: [],
      page: { has_more: false },
    }));
    const router = createMemoryRouter(
      [
        {
          element: <WorkItemStoryPage />,
          path: "/t/:tenantId/work-items/:workItemId",
        },
      ],
      {
        initialEntries: ["/t/tenant-northstar/work-items/workitem-follow-up"],
      },
    );
    render(
      <QueryClientProvider
        client={
          new QueryClient({ defaultOptions: { queries: { retry: false } } })
        }
      >
        <TeamHubRuntimeProvider runtime={runtime}>
          <RouterProvider router={router} />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(await screen.findByText("Call Lisa about the quote.")).toBeVisible();
    expect(screen.getByText("Your Pocket note from that day")).toBeVisible();
  });
  it("says when an assignee is not in the room doing the work", async () => {
    const runtime = createTestTeamHubRuntime();
    const human = runtime.seed.identity.actors[0]!;
    runtime.server.on("GET", "/v0/rooms/{roomId}/members", () => ({
      items: [
        {
          added_by: human,
          actor: human,
          joined_at: "2026-11-14T01:00:00Z",
          role: "owner",
          room_id: "room-login",
          updated_at: "2026-11-14T01:00:00Z",
        },
      ],
      page: { has_more: false },
    }));
    runtime.seed.workItems = [
      {
        assignees: [
          {
            actor: {
              display_name: "Codex",
              id: "actor-codex",
              kind: "agent",
              tenant_id: "tenant-northstar",
            },
            assigned_at: "2026-11-14T01:00:00Z",
            assigned_by: human,
          },
        ],
        created_at: "2026-11-14T01:00:00Z",
        created_by: human,
        description: "Write the follow-up.",
        explicit_access_grants: [],
        id: "workitem-follow-up",
        kind: "issue",
        number: 7,
        priority: "medium",
        referenced_actors: [],
        state: "open",
        tenant_id: "tenant-northstar",
        title: "Send the follow-up",
        updated_at: "2026-11-14T01:00:00Z",
        updated_by: human,
        version: 1,
        work_room_id: "room-login",
      },
    ];
    runtime.server.on("GET", "/v0/work-items/{workItemId}/timeline", () => ({
      items: [],
      page: { has_more: false },
    }));
    const router = createMemoryRouter(
      [
        {
          element: <WorkItemStoryPage />,
          path: "/t/:tenantId/work-items/:workItemId",
        },
      ],
      {
        initialEntries: ["/t/tenant-northstar/work-items/workitem-follow-up"],
      },
    );
    render(
      <QueryClientProvider
        client={
          new QueryClient({ defaultOptions: { queries: { retry: false } } })
        }
      >
        <TeamHubRuntimeProvider runtime={runtime}>
          <RouterProvider router={router} />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(
      await screen.findByText(
        "Codex is assigned and is not in the room doing this work.",
      ),
    ).toBeVisible();
  });

  it("distinguishes a failed load with a Retry button from a 404 not-found state", async () => {
    const runtime = createTestTeamHubRuntime();
    const human = runtime.seed.identity.actors[0]!;
    const item: TeamHubWorkItem = {
      assignees: [],
      created_at: "2026-11-14T01:00:00Z",
      created_by: human,
      description: "Recovered after retry.",
      explicit_access_grants: [],
      id: "workitem-flaky",
      kind: "issue",
      number: 9,
      priority: "medium",
      referenced_actors: [],
      state: "open",
      tenant_id: "tenant-northstar",
      title: "Flaky work item",
      updated_at: "2026-11-14T01:00:00Z",
      updated_by: human,
      version: 1,
    };
    const getItem = vi
      .fn<TestRouteHandler>()
      .mockReturnValueOnce(
        teamHubErrorResponse(
          503,
          "TEAMHUB_UNAVAILABLE",
          "TeamHub is temporarily unavailable.",
        ),
      )
      .mockReturnValueOnce(item);
    runtime.server
      .on("GET", "/v0/work-items/{workItemId}", getItem)
      .on("GET", "/v0/work-items/{workItemId}/timeline", () => ({
        items: [],
        page: { has_more: false },
      }));
    const router = createMemoryRouter(
      [
        {
          element: <WorkItemStoryPage />,
          path: "/t/:tenantId/work-items/:workItemId",
        },
      ],
      {
        initialEntries: ["/t/tenant-northstar/work-items/workitem-flaky"],
      },
    );
    render(
      <QueryClientProvider
        client={
          new QueryClient({ defaultOptions: { queries: { retry: false } } })
        }
      >
        <TeamHubRuntimeProvider runtime={runtime}>
          <RouterProvider router={router} />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("TeamHub is temporarily unavailable.");
    expect(screen.queryByText("This Work Item is not in Tasks.")).toBeNull();
    fireEvent.click(within(alert).getByRole("button", { name: "Retry" }));

    expect(
      await screen.findByRole("heading", { name: "Flaky work item" }),
    ).toBeVisible();
    expect(getItem).toHaveBeenCalledTimes(2);
  });

  it("preserves view mode and filter query parameters in the Back to dashboard link", async () => {
    const runtime = createTestTeamHubRuntime();
    const human = runtime.seed.identity.actors[0]!;
    runtime.seed.workItems = [
      {
        assignees: [],
        created_at: "2026-11-14T01:00:00Z",
        created_by: human,
        description: "Keep filters on return.",
        explicit_access_grants: [],
        id: "workitem-return",
        kind: "issue",
        number: 9,
        priority: "high",
        referenced_actors: [],
        state: "open",
        tenant_id: "tenant-northstar",
        title: "Preserve filters",
        updated_at: "2026-11-14T01:00:00Z",
        updated_by: human,
        version: 1,
      },
    ];
    runtime.server.on("GET", "/v0/work-items/{workItemId}/timeline", () => ({
      items: [],
      page: { has_more: false },
    }));
    const router = createMemoryRouter(
      [
        {
          element: <WorkItemStoryPage />,
          path: "/t/:tenantId/work-items/:workItemId",
        },
      ],
      {
        initialEntries: [
          "/t/tenant-northstar/work-items/workitem-return?view=list&priority=high&q=bug",
        ],
      },
    );
    render(
      <QueryClientProvider
        client={
          new QueryClient({ defaultOptions: { queries: { retry: false } } })
        }
      >
        <TeamHubRuntimeProvider runtime={runtime}>
          <RouterProvider router={router} />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const backLink = await screen.findByRole("link", {
      name: "Back to Tasks",
    });
    expect(backLink).toHaveAttribute(
      "href",
      "/t/tenant-northstar/dashboard/workitem-return?view=list&priority=high&q=bug",
    );
  });

  it("localizes timeline activity lines in zh-CN", async () => {
    await setLanguage("zh-CN");
    expect(
      workItemActivityText({
        actor: { display_name: "Codex" },
        kind: "created",
      }),
    ).toBe(zhCN.workItems.storyCreated.replace("{name}", "Codex"));
    expect(
      workItemActivityText({
        actor: { display_name: "Codex" },
        from_state: "open",
        kind: "state_transitioned",
        to_state: "in_progress",
      }),
    ).toBe(
      zhCN.workItems.storyStateTransitioned
        .replace("{name}", "Codex")
        .replace("{from}", zhCN.workItems.storyStateOpen)
        .replace("{to}", zhCN.workItems.storyStateInProgress),
    );
    expect(updateFailureMessage(null)).toBe(zhCN.workItems.updateFailed);
    resetLanguageForTest();
    expect(updateFailureMessage(null)).toBe(
      "The Work Item could not be updated.",
    );
  });

  it("renders hierarchy and deliverables on the story page and supports close guard force close", async () => {
    const runtime = createTestTeamHubRuntime();
    const human = runtime.seed.identity.actors[0]!;
    const item: TeamHubWorkItem = {
      assignees: [],
      child_work_items: [
        {
          id: "workitem-sub-1",
          number: 102,
          state: "in_progress",
          title: "Run regression suite",
        },
      ],
      created_at: "2026-11-14T01:00:00Z",
      created_by: human,
      deliverables: [
        {
          kind: "report",
          label: "Audit report",
          ref: "docs/audit-report.md",
          summary: "Full verification summary",
        },
      ],
      description: "Full story details.",
      explicit_access_grants: [],
      id: "workitem-story-guard",
      kind: "issue",
      number: 101,
      parent_work_item: {
        id: "workitem-epic-100",
        number: 100,
        state: "in_progress",
        title: "Release readiness",
      },
      priority: "high",
      referenced_actors: [],
      state: "in_progress",
      tenant_id: "tenant-northstar",
      title: "Story close guard item",
      updated_at: "2026-11-14T02:00:00Z",
      updated_by: human,
      version: 2,
    };
    runtime.seed.workItems = [item];
    const transitions: unknown[] = [];
    runtime.server
      .on("GET", "/v0/work-items/{workItemId}/timeline", () => ({
        items: [],
        page: { has_more: false },
      }))
      .on("POST", "/v0/work-items/{workItemId}/transitions", ({ body }) => {
        const payload = body as {
          force?: boolean;
          force_reason?: string;
          resolution?: TeamHubWorkItem["resolution"];
          state: TeamHubWorkItem["state"];
        };
        transitions.push(payload);
        if (payload.state === "resolved" && !payload.force) {
          return new Response(
            JSON.stringify({
              error: {
                code: "WORK_ITEM_HAS_OPEN_WORK",
                details: [
                  {
                    code: "open_child_work_item",
                    field: "children",
                    reason:
                      "#102 Run regression suite [in_progress] (workitem-sub-1)",
                  },
                ],
                message: "work item has open work blocking close",
                request_id: "req-story-guard",
              },
            }),
            {
              headers: { "Content-Type": "application/json" },
              status: 409,
            },
          );
        }
        const updated: TeamHubWorkItem = {
          ...item,
          resolution: payload.resolution ?? "completed",
          state: payload.state,
          version: item.version + 1,
        };
        runtime.seed.workItems = [updated];
        return updated;
      });

    const router = createMemoryRouter(
      [
        {
          element: <WorkItemStoryPage />,
          path: "/t/:tenantId/work-items/:workItemId",
        },
      ],
      {
        initialEntries: ["/t/tenant-northstar/work-items/workitem-story-guard"],
      },
    );
    render(
      <QueryClientProvider
        client={
          new QueryClient({ defaultOptions: { queries: { retry: false } } })
        }
      >
        <TeamHubRuntimeProvider runtime={runtime}>
          <RouterProvider router={router} />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(
      await screen.findByRole("heading", { name: "Story close guard item" }),
    ).toBeVisible();
    const hierarchy = screen.getByTestId("agent-task-hierarchy-section");
    expect(within(hierarchy).getByText("Release readiness")).toBeVisible();
    expect(within(hierarchy).getByText("Run regression suite")).toBeVisible();
    const deliverables = screen.getByTestId("agent-task-deliverables-section");
    expect(within(deliverables).getByText("Audit report")).toBeVisible();
    expect(
      within(deliverables).getByText("docs/audit-report.md"),
    ).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: "Resolve" }));
    const banner = await screen.findByTestId("close-guard-banner");
    expect(banner).toHaveTextContent("#102 Run regression suite");

    fireEvent.click(
      within(banner).getByRole("button", { name: "Force close with reason" }),
    );
    fireEvent.change(within(banner).getByLabelText("Force close reason"), {
      target: { value: "Tracked in follow-up item" },
    });
    fireEvent.click(
      within(banner).getByRole("button", { name: "Confirm force close" }),
    );

    await waitFor(() =>
      expect(transitions).toContainEqual(
        expect.objectContaining({
          force: true,
          force_reason: "Tracked in follow-up item",
          resolution: "completed",
          state: "resolved",
        }),
      ),
    );
    await waitFor(() =>
      expect(screen.queryByTestId("close-guard-banner")).toBeNull(),
    );
  });

  it("hides TaskTerminalButton when terminal-workspace Core Module is disabled (#1205)", async () => {
    const runtime = createTestTeamHubRuntime();
    const human = runtime.seed.identity.actors[0]!;
    runtime.seed.workItems = [
      {
        assignees: [],
        created_at: "2026-11-14T01:00:00Z",
        created_by: human,
        description: "Terminal toggle check.",
        explicit_access_grants: [],
        id: "workitem-terminal-gate",
        kind: "task",
        number: 77,
        priority: "medium",
        referenced_actors: [],
        state: "in_progress",
        tenant_id: "tenant-northstar",
        title: "Verify terminal module gate",
        updated_at: "2026-11-14T02:00:00Z",
        updated_by: human,
        version: 1,
        work_room_id: "room-term",
      },
    ];
    runtime.server.on("GET", "/v0/work-items/{workItemId}/timeline", () => ({
      items: [],
      page: { has_more: false },
    }));

    const renderWithTerminalModule = (disabled: boolean) => {
      const router = createMemoryRouter(
        [
          {
            element: <WorkItemStoryPage />,
            path: "/t/:tenantId/work-items/:workItemId",
          },
        ],
        {
          initialEntries: [
            "/t/tenant-northstar/work-items/workitem-terminal-gate",
          ],
        },
      );
      return render(
        <QueryClientProvider
          client={
            new QueryClient({ defaultOptions: { queries: { retry: false } } })
          }
        >
          <TeamHubRuntimeProvider runtime={runtime}>
            <CoreModulesProvider
              accountId="acc_term"
              initialOverride={{
                disabledIds: disabled ? ["terminal-workspace"] : [],
              }}
            >
              <RouterProvider router={router} />
            </CoreModulesProvider>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>,
      );
    };

    const enabledView = renderWithTerminalModule(false);
    expect(
      await screen.findByRole("heading", {
        name: "Verify terminal module gate",
      }),
    ).toBeVisible();
    expect(
      screen.getByRole("button", { name: "Open task terminal" }),
    ).toBeVisible();
    enabledView.unmount();

    renderWithTerminalModule(true);
    expect(
      await screen.findByRole("heading", {
        name: "Verify terminal module gate",
      }),
    ).toBeVisible();
    expect(
      screen.queryByRole("button", { name: "Open task terminal" }),
    ).toBeNull();
  });

  it("blocks duplicate transition POSTs on rapid double-click and survives malformed created_at (#1332)", async () => {
    const runtime = createTestTeamHubRuntime();
    const human = runtime.seed.identity.actors[0]!;
    const item: TeamHubWorkItem = {
      assignees: [],
      created_at: "not-a-valid-date",
      created_by: human,
      description: "Double-click lock check.",
      explicit_access_grants: [],
      id: "workitem-dblclick-lock",
      kind: "issue",
      number: 88,
      priority: "high",
      referenced_actors: [],
      state: "in_progress",
      tenant_id: "tenant-northstar",
      title: "Guard rapid story transitions",
      updated_at: "2026-11-14T02:00:00Z",
      updated_by: human,
      version: 3,
    };
    runtime.seed.workItems = [item];
    let releaseTransition!: (value: TeamHubWorkItem) => void;
    const transitionSpy = vi.fn(
      () =>
        new Promise<TeamHubWorkItem>((resolve) => {
          releaseTransition = resolve;
        }),
    );
    runtime.server
      .on("GET", "/v0/work-items/{workItemId}/timeline", () => ({
        items: [],
        page: { has_more: false },
      }))
      .on("POST", "/v0/work-items/{workItemId}/transitions", transitionSpy);

    const router = createMemoryRouter(
      [
        {
          element: <WorkItemStoryPage />,
          path: "/t/:tenantId/work-items/:workItemId",
        },
      ],
      {
        initialEntries: [
          "/t/tenant-northstar/work-items/workitem-dblclick-lock",
        ],
      },
    );
    render(
      <QueryClientProvider
        client={
          new QueryClient({ defaultOptions: { queries: { retry: false } } })
        }
      >
        <TeamHubRuntimeProvider runtime={runtime}>
          <RouterProvider router={router} />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(
      await screen.findByRole("heading", {
        name: "Guard rapid story transitions",
      }),
    ).toBeVisible();
    const resolveButton = screen.getByRole("button", { name: "Resolve" });
    fireEvent.click(resolveButton);
    fireEvent.click(resolveButton);

    await waitFor(() => expect(transitionSpy).toHaveBeenCalledTimes(1));

    const resolvedItem: TeamHubWorkItem = {
      ...item,
      resolution: "completed",
      state: "resolved",
      version: 4,
    };
    runtime.seed.workItems = [resolvedItem];
    releaseTransition(resolvedItem);

    expect(await screen.findByRole("button", { name: "Reopen" })).toBeVisible();
    expect(transitionSpy).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("alert")).toBeNull();
  });
});
