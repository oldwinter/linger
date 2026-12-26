import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { Suspense, type ReactNode } from "react";
import {
  MemoryRouter,
  Route,
  Routes,
  useLocation,
  useNavigate,
} from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  createTestTeamHubRuntime,
  type TestTeamHubRuntime,
} from "@/test/teamhub-test-runtime";
import {
  teamHubErrorResponse,
  type TestRouteHandler,
} from "@/test/teamhub-test-server";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";

import type {
  TeamHubWorkItem,
  TeamHubWorkItemPage,
} from "@/features/teamhub/teamhub-types";
import { formatWorkItemDate } from "./work-item-format";
import { tenantWorkItemTargetQueryKey } from "./work-item-queries";
import { WorkItemsPage } from "./work-items-page";
import { setLanguage, translate } from "@/i18n/language";
import { workItemsMessages as m } from "./work-items.messages";
import { workItemsViewMessages as vm } from "./work-items-view.messages";

const download = vi.hoisted(() => ({ triggerArtifactDownload: vi.fn() }));

vi.mock(
  "@/features/rooms/files/artifact-preview-loader",
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import("@/features/rooms/files/artifact-preview-loader")
    >()),
    triggerArtifactDownload: download.triggerArtifactDownload,
  }),
);

beforeEach(() => {
  download.triggerArtifactDownload.mockReset();
  globalThis.localStorage?.clear();
});

describe("Dashboard page", () => {
  it("renders the authoritative lifecycle as a five-column read-only board", async () => {
    const runtime = await testRuntime();
    const identity = runtime.seed.identity;
    const human = identity.actors[0]!;
    seedWorkItems(runtime, [
      workItem(human, { id: "workitem-todo", title: "Plan release" }),
      workItem(human, {
        id: "workitem-progress",
        state: "in_progress",
        title: "Implement release",
      }),
      workItem(human, {
        id: "workitem-done",
        resolution: "completed",
        state: "resolved",
        title: "Verify release",
      }),
      workItem(human, {
        id: "workitem-closed",
        resolution: "not_planned",
        state: "resolved",
        title: "Retire old release",
      }),
    ]);

    renderPage(runtime, "/t/tenant-northstar/dashboard?view=board");

    expect(await screen.findByRole("heading", { name: "Tasks" })).toBeVisible();
    // Default Active tab keeps focus on active columns while Completed tracks resolved items.
    expect(
      within(screen.getByRole("region", { name: "Todo" })).getByText(
        "Plan release",
      ),
    ).toBeVisible();
    expect(
      within(screen.getByRole("region", { name: "In progress" })).getByText(
        "Implement release",
      ),
    ).toBeVisible();
    expect(
      screen.queryByRole("region", { name: "Done" }),
    ).not.toBeInTheDocument();
    expect(screen.getByRole("tab", { name: /Completed.*\(2\)/ })).toBeVisible();

    fireEvent.click(screen.getByRole("tab", { name: /^All/ }));
    expect(
      within(screen.getByRole("region", { name: "Done" })).getByText(
        "Verify release",
      ),
    ).toBeVisible();
    expect(
      within(screen.getByRole("region", { name: "Closed" })).getByText(
        "Retire old release",
      ),
    ).toBeVisible();
    expect(
      screen.queryByRole("button", { name: "Create Work Item" }),
    ).not.toBeInTheDocument();
  });

  it("leads Todo with a promise whose day ended", async () => {
    const runtime = await testRuntime();
    const human = runtime.seed.identity.actors[0]!;
    seedWorkItems(runtime, [
      workItem(human, {
        created_at: new Date().toISOString(),
        id: "workitem-newer",
        title: "Newer open work",
        updated_at: new Date().toISOString(),
      }),
      workItem(human, {
        assignees: [assignment(human)],
        created_at: "2026-01-02T00:00:00.000Z",
        id: "workitem-promise",
        title: "Send the deck",
        updated_at: "2026-01-02T00:00:00.000Z",
      }),
    ]);
    renderPage(runtime, "/t/tenant-northstar/dashboard?view=board");

    const todo = await screen.findByRole("region", { name: "Todo" });
    await waitFor(() =>
      expect(
        within(todo)
          .getAllByRole("link")
          .filter((card) => card.hasAttribute("data-work-item-id"))
          .map((card) => card.getAttribute("data-work-item-id")),
      ).toEqual(["workitem-promise", "workitem-newer"]),
    );
  });

  it("opens a detail drawer for deep-linked Work Items and closes cleanly", async () => {
    const runtime = await testRuntime();
    const identity = runtime.seed.identity;
    const human = identity.actors[0]!;
    const item = workItem(human, {
      description: "Investigate delegated task completion.",
      id: "workitem-linked",
      kind: "task",
      origin_room_id: "room-all",
      state: "in_progress",
      task_execution: {
        control_revision: 1,
        control_settled_revision: 1,
        desired_control: "run",
        execution_revision: 2,
        execution_updated_at: "2026-07-30T01:00:00Z",
        generation: 1,
        pending_control: false,
        reason_code: "run_succeeded",
        status: "idle",
      },
      title: "Linked task",
    });
    seedWorkItems(runtime, [item]);

    renderPage(runtime, "/t/tenant-northstar/dashboard/workitem-linked");

    const card = await findWorkItemCard("Linked task");
    expect(card).toHaveAttribute("aria-current", "location");
    expect(card).toHaveFocus();

    const detail = screen.getByRole("complementary", {
      name: "Work Item details",
    });
    expect(
      within(detail).getByRole("heading", { name: "Linked task" }),
    ).toBeVisible();
    expect(
      within(detail).getByText("Investigate delegated task completion."),
    ).toBeVisible();
    expect(
      within(detail).getByText("Run finished (awaiting resolution)"),
    ).toBeVisible();
    expect(within(detail).getByRole("link", { name: "#all" })).toHaveAttribute(
      "href",
      "/t/tenant-northstar/rooms/room-all/chat",
    );

    const closeButton = within(detail).getByRole("button", {
      name: "Close detail",
    });
    expect(closeButton).toHaveAttribute("data-voice-close");
    fireEvent.click(closeButton);
    expect(
      screen.queryByRole("complementary", { name: "Work Item details" }),
    ).not.toBeInTheDocument();
    expect(screen.getByTestId("location")).toHaveTextContent(
      "/t/tenant-northstar/dashboard",
    );
  });

  it("lists Work Item comments and posts new comments with segments and Idempotency-Key", async () => {
    const runtime = await testRuntime();
    const identity = runtime.seed.identity;
    const human = identity.actors[0]!;
    const item = workItem(human, {
      id: "workitem-commented",
      title: "Verify comments",
    });
    seedWorkItems(runtime, [item]);
    const comments = [
      {
        author: human,
        body: "Initial triage note",
        created_at: "2026-07-30T01:00:00Z",
        id: "comment-1",
        segments: [{ content: "Initial triage note", type: "text" }],
        tenant_id: "tenant-northstar",
        updated_at: "2026-07-30T01:00:00Z",
        version: 1,
        work_item_id: item.id,
      },
    ];
    let capturedBody: unknown;
    let capturedIdempotencyKey: string | null = null;
    runtime.server
      .on("GET", "/v0/work-items/{workItemId}/comments", () => ({
        items: comments,
        page: { has_more: false },
      }))
      .on(
        "POST",
        "/v0/work-items/{workItemId}/comments",
        ({ body, request }) => {
          capturedBody = body;
          capturedIdempotencyKey = request.headers.get("Idempotency-Key");
          const payload = body as {
            body: string;
            segments: Array<{ content: string; type: "text" }>;
          };
          const created = {
            author: human,
            body: payload.body,
            created_at: "2026-07-30T02:00:00Z",
            id: "comment-2",
            segments: payload.segments,
            tenant_id: "tenant-northstar",
            updated_at: "2026-07-30T02:00:00Z",
            version: 1,
            work_item_id: item.id,
          };
          comments.push(created);
          return Response.json(created, { status: 201 });
        },
      );

    renderPage(runtime, "/t/tenant-northstar/dashboard/workitem-commented");

    const detail = await screen.findByRole("complementary", {
      name: "Work Item details",
    });
    expect(
      await within(detail).findByText("Initial triage note"),
    ).toBeVisible();
    const expectedCommentTime = new Intl.DateTimeFormat("en-US", {
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
      month: "short",
    }).format(new Date("2026-07-30T01:00:00Z"));
    expect(within(detail).getByText(expectedCommentTime)).toBeVisible();

    const input = within(detail).getByRole("textbox", {
      name: "Add a comment",
    });
    fireEvent.change(input, {
      target: { value: "Follow-up \u4e2d\u6587 note" },
    });
    const submitButton = within(detail).getByRole("button", {
      name: "Comment",
    });
    expect(submitButton).toHaveAttribute("data-voice-risk", "never");
    fireEvent.click(submitButton);

    expect(
      await within(detail).findByText("Follow-up \u4e2d\u6587 note"),
    ).toBeVisible();
    expect(capturedIdempotencyKey).toBeTruthy();
    expect(capturedBody).toEqual({
      body: "Follow-up \u4e2d\u6587 note",
      segments: [{ content: "Follow-up \u4e2d\u6587 note", type: "text" }],
    });
    expect(input).toHaveValue("");
  });

  it("reuses the same Idempotency-Key when retrying a 500 comment POST unchanged and mints a new key after editing the draft", async () => {
    const runtime = await testRuntime();
    const identity = runtime.seed.identity;
    const human = identity.actors[0]!;
    const item = workItem(human, {
      id: "workitem-idempotent-retry",
      title: "Retry comment idempotently",
    });
    seedWorkItems(runtime, [item]);
    const comments: Array<{
      author: typeof human;
      body: string;
      created_at: string;
      id: string;
      segments: Array<{ content: string; type: "text" }>;
      tenant_id: string;
      updated_at: string;
      version: number;
      work_item_id: string;
    }> = [];
    const requests: Array<{ body: string; key: string | null }> = [];
    let attempt = 0;
    runtime.server
      .on("GET", "/v0/work-items/{workItemId}/comments", () => ({
        items: comments,
        page: { has_more: false },
      }))
      .on(
        "POST",
        "/v0/work-items/{workItemId}/comments",
        ({ body, request }) => {
          attempt += 1;
          const payload = body as {
            body: string;
            segments: Array<{ content: string; type: "text" }>;
          };
          requests.push({
            body: payload.body,
            key: request.headers.get("Idempotency-Key"),
          });
          if (attempt === 1 || attempt === 3) {
            return teamHubErrorResponse(
              500,
              "INTERNAL_ERROR",
              "Server error saving comment.",
            );
          }
          const created = {
            author: human,
            body: payload.body,
            created_at: "2026-07-30T02:30:00Z",
            id: `comment-idempotent-${attempt}`,
            segments: payload.segments,
            tenant_id: "tenant-northstar",
            updated_at: "2026-07-30T02:30:00Z",
            version: 1,
            work_item_id: item.id,
          };
          comments.push(created);
          return Response.json(created, { status: 201 });
        },
      );

    renderPage(
      runtime,
      "/t/tenant-northstar/dashboard/workitem-idempotent-retry",
    );

    const detail = await screen.findByRole("complementary", {
      name: "Work Item details",
    });
    const input = within(detail).getByRole("textbox", {
      name: "Add a comment",
    });
    const submit = within(detail).getByRole("button", { name: "Comment" });

    // First POST returns 500; resubmitting the unchanged draft reuses the exact same key.
    fireEvent.change(input, { target: { value: "Stable retry draft" } });
    fireEvent.click(submit);
    expect(await within(detail).findByRole("alert")).toHaveTextContent(
      "Something went wrong on the server. Try again.",
    );
    expect(input).toHaveValue("Stable retry draft");

    fireEvent.click(submit);
    expect(await within(detail).findByText("Stable retry draft")).toBeVisible();
    expect(requests).toHaveLength(2);
    expect(requests[0]?.key).toBeTruthy();
    expect(requests[1]?.key).toBe(requests[0]?.key);

    // Editing the draft after a 500 failure mints a fresh Idempotency-Key.
    fireEvent.change(input, { target: { value: "Draft before edit" } });
    fireEvent.click(submit);
    expect(await within(detail).findByRole("alert")).toHaveTextContent(
      "Something went wrong on the server. Try again.",
    );

    fireEvent.change(input, { target: { value: "Draft after edit" } });
    fireEvent.click(submit);
    expect(await within(detail).findByText("Draft after edit")).toBeVisible();
    expect(requests).toHaveLength(4);
    expect(requests[2]?.key).toBeTruthy();
    expect(requests[3]?.key).toBeTruthy();
    expect(requests[2]?.key).not.toBe(requests[1]?.key);
    expect(requests[3]?.key).not.toBe(requests[2]?.key);
  });

  it("guards Escape during IME composition or handled events, keeps the mobile overlay drawer bounded with a pinned comment form, and surfaces comment POST errors", async () => {
    const runtime = await testRuntime();
    const identity = runtime.seed.identity;
    const human = identity.actors[0]!;
    const item = workItem(human, {
      description: "Long description\n".repeat(40),
      id: "workitem-drawer-ux",
      title: "Verify drawer guards",
    });
    seedWorkItems(runtime, [item]);
    const comments: Array<{
      author: typeof human;
      body: string;
      created_at: string;
      id: string;
      segments: Array<{ content: string; type: "text" }>;
      tenant_id: string;
      updated_at: string;
      version: number;
      work_item_id: string;
    }> = [];
    let postAttempts = 0;
    const idempotencyKeys: Array<string | null> = [];
    runtime.server
      .on("GET", "/v0/work-items/{workItemId}/comments", () => ({
        items: comments,
        page: { has_more: false },
      }))
      .on(
        "POST",
        "/v0/work-items/{workItemId}/comments",
        ({ body, request }) => {
          postAttempts += 1;
          idempotencyKeys.push(request.headers.get("Idempotency-Key"));
          if (postAttempts <= 2) {
            return teamHubErrorResponse(
              503,
              "TEAMHUB_UNAVAILABLE",
              "Couldn't save comment right now.",
            );
          }
          const payload = body as {
            body: string;
            segments: Array<{ content: string; type: "text" }>;
          };
          const created = {
            author: human,
            body: payload.body,
            created_at: "2026-07-30T03:00:00Z",
            id: `comment-retry-${postAttempts}`,
            segments: payload.segments,
            tenant_id: "tenant-northstar",
            updated_at: "2026-07-30T03:00:00Z",
            version: 1,
            work_item_id: item.id,
          };
          comments.push(created);
          return Response.json(created, { status: 201 });
        },
      );

    renderPage(runtime, "/t/tenant-northstar/dashboard/workitem-drawer-ux");

    const detail = await screen.findByRole("complementary", {
      name: "Work Item details",
    });
    expect(detail.parentElement).toHaveClass("relative", "overflow-hidden");
    expect(detail).toHaveClass(
      "fixed",
      "inset-0",
      "z-40",
      "overflow-hidden",
      "lg:static",
      "lg:inset-auto",
      "lg:z-auto",
      "lg:w-[400px]",
      "lg:shrink-0",
    );
    expect(detail).not.toHaveClass("shrink-0");

    const input = within(detail).getByRole("textbox", {
      name: "Add a comment",
    });
    const form = input.closest("form")!;
    expect(form).toHaveClass("shrink-0");
    expect(form.previousElementSibling).toHaveClass(
      "min-h-0",
      "flex-1",
      "overflow-y-auto",
    );

    // Comment POST failure surfaces an alert without dropping the typed draft,
    // reuses the same Idempotency-Key when retried unchanged, rotates the key
    // when edited or after success, and clears the alert on edit.
    fireEvent.change(input, { target: { value: "First attempt" } });
    fireEvent.click(within(detail).getByRole("button", { name: "Comment" }));
    expect(await within(detail).findByRole("alert")).toHaveTextContent(
      "Couldn't save comment right now.",
    );
    expect(input).toHaveValue("First attempt");

    // Retrying the unchanged draft reuses the exact same Idempotency-Key.
    fireEvent.click(within(detail).getByRole("button", { name: "Comment" }));
    expect(await within(detail).findByRole("alert")).toHaveTextContent(
      "Couldn't save comment right now.",
    );
    expect(idempotencyKeys).toHaveLength(2);
    expect(idempotencyKeys[0]).toBeTruthy();
    expect(idempotencyKeys[1]).toBe(idempotencyKeys[0]);

    // Editing the draft generates a new Idempotency-Key.
    fireEvent.change(input, { target: { value: "Second attempt" } });
    expect(within(detail).queryByRole("alert")).not.toBeInTheDocument();
    fireEvent.click(within(detail).getByRole("button", { name: "Comment" }));
    expect(await within(detail).findByText("Second attempt")).toBeVisible();
    expect(input).toHaveValue("");
    expect(idempotencyKeys).toHaveLength(3);
    expect(idempotencyKeys[2]).toBeTruthy();
    expect(idempotencyKeys[2]).not.toBe(idempotencyKeys[1]);

    // A new comment after success gets a fresh Idempotency-Key.
    fireEvent.change(input, { target: { value: "Third attempt" } });
    fireEvent.click(within(detail).getByRole("button", { name: "Comment" }));
    expect(await within(detail).findByText("Third attempt")).toBeVisible();
    expect(idempotencyKeys).toHaveLength(4);
    expect(idempotencyKeys[3]).toBeTruthy();
    expect(idempotencyKeys[3]).not.toBe(idempotencyKeys[2]);

    // Escape is ignored during IME composition (isComposing / keyCode 229)
    // and when an inner control already prevented default.
    const composingEvent = new KeyboardEvent("keydown", {
      bubbles: true,
      isComposing: true,
      key: "Escape",
    });
    act(() => {
      window.dispatchEvent(composingEvent);
    });
    expect(
      screen.getByRole("complementary", { name: "Work Item details" }),
    ).toBeVisible();

    const imeKeyCodeEvent = new KeyboardEvent("keydown", {
      bubbles: true,
      key: "Escape",
    });
    Object.defineProperty(imeKeyCodeEvent, "keyCode", { value: 229 });
    act(() => {
      window.dispatchEvent(imeKeyCodeEvent);
    });
    expect(
      screen.getByRole("complementary", { name: "Work Item details" }),
    ).toBeVisible();

    const handledEvent = new KeyboardEvent("keydown", {
      bubbles: true,
      cancelable: true,
      key: "Escape",
    });
    handledEvent.preventDefault();
    act(() => {
      window.dispatchEvent(handledEvent);
    });
    expect(
      screen.getByRole("complementary", { name: "Work Item details" }),
    ).toBeVisible();

    // Unhandled Escape closes the drawer.
    fireEvent.keyDown(window, { key: "Escape" });
    expect(
      screen.queryByRole("complementary", { name: "Work Item details" }),
    ).not.toBeInTheDocument();
  });

  it("creates an issue without exposing other Work Item mutation controls", async () => {
    const runtime = await testRuntime();
    const identity = runtime.seed.identity;
    const human = identity.actors[0]!;
    seedWorkItems(runtime, [workItem(human)]);

    renderPage(runtime);
    await screen.findByText("Fix login failure");

    const newIssueButton = screen.getByRole("button", { name: "New issue" });
    expect(newIssueButton).toBeVisible();
    expect(newIssueButton).toHaveClass("rounded-lg");
    const filters = screen.getByRole("group", { name: "Work Item filters" });
    const sidebar = screen.queryByRole("complementary", {
      name: "Tasks sidebar",
    });
    fireEvent.click(within(filters).getByRole("button", { name: /^More/ }));
    expect(
      within(filters).getByRole("button", { name: "Archived" }),
    ).toBeVisible();
    expect(
      screen
        .queryAllByRole("button", {
          name: /create|edit|archive|assign(?:ment)?|comment|start (?:agent )?run|cancel (?:agent )?run/i,
        })
        .filter(
          (button) => !filters.contains(button) && !sidebar?.contains(button),
        ),
    ).toEqual([]);
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
  });

  it("shows Room, creator, and assignee identity without actor filters", async () => {
    const runtime = await testRuntime();
    const identity = runtime.seed.identity;
    const human = identity.actors[0]!;
    const actors = runtime.seed.actors;
    const agent = actors.find((actor) => actor.id === "actor-codex")!;
    seedWorkItems(runtime, [
      workItem(human, {
        assignees: [
          {
            actor: agent,
            assigned_at: "2026-07-30T00:00:00Z",
            assigned_by: human,
          },
        ],
        origin_room_id: "room-all",
        priority: "high",
        title: "Ship release",
      }),
    ]);

    renderPage(runtime, "/t/tenant-northstar/dashboard?view=board");

    const card = await findWorkItemCard("Ship release");
    expect(within(card).getByText("High")).toBeVisible();
    expect(within(card).getByText("Jenny Bin")).toBeVisible();
    expect(
      within(card).getByRole("group", { name: "Assigned to Codex" }),
    ).toBeVisible();
    expect(
      within(card).getByRole("img", { name: "Codex avatar" }),
    ).toBeVisible();
    expect(within(card).queryByText(/Creator:/)).not.toBeInTheDocument();
    expect(within(card).queryByText(/Assignees:/)).not.toBeInTheDocument();
    expect(within(card).getByText("#all")).toBeVisible();
    expect(
      within(card).getByText(
        formatWorkItemDate("2026-07-30T00:00:00Z", "en-US"),
      ),
    ).toBeVisible();
    expect(within(card).queryByText("Todo")).not.toBeInTheDocument();
  });

  it("wires the loaded Another Me Room into source labels", async () => {
    const runtime = await testRuntime();
    const human = runtime.seed.identity.actors[0]!;
    seedWorkItems(runtime, [
      workItem(human, {
        id: "workitem-another-me-room",
        origin_room_id: "room-another-me",
        title: "Another Me source",
      }),
    ]);

    renderPage(runtime, "/t/tenant-northstar/dashboard?view=list");

    expect(
      await screen.findByRole("link", { name: "#Jenny's Delegate" }),
    ).toBeVisible();
  });

  it("wraps an unbroken Work Item title inside its card", async () => {
    const runtime = await testRuntime();
    const identity = runtime.seed.identity;
    const human = identity.actors[0]!;
    const title = "UnbrokenWorkItemTitle".repeat(12);
    seedWorkItems(runtime, [workItem(human, { title })]);

    renderPage(runtime);

    expect(await screen.findByText(title)).toHaveClass(
      "[overflow-wrap:anywhere]",
    );
  });

  it("labels board progress and goal links with their Work Item title", async () => {
    const runtime = await testRuntime();
    const human = runtime.seed.identity.actors[0]!;
    seedWorkItems(runtime, [
      workItem(human, {
        goal_id: "goal-release",
        goal_title: "Release goal",
        id: "workitem-labeled",
        title: "Publish release notes",
      }),
    ]);

    renderPage(runtime, "/t/tenant-northstar/dashboard?view=board");

    expect(
      await screen.findByRole("link", {
        name: "What happened for Publish release notes",
      }),
    ).toBeVisible();
    expect(
      screen.getByRole("link", { name: "Open goal Release goal" }),
    ).toBeVisible();
  });

  it("labels list progress links with their Work Item title", async () => {
    const runtime = await testRuntime();
    const human = runtime.seed.identity.actors[0]!;
    seedWorkItems(runtime, [
      workItem(human, {
        id: "workitem-list-labeled",
        title: "Review release notes",
      }),
    ]);

    renderPage(runtime, "/t/tenant-northstar/dashboard?view=list");

    expect(
      await screen.findByRole("link", {
        name: "What happened for Review release notes",
      }),
    ).toBeVisible();
  });

  it("keeps target link names aligned with visible Chinese labels", async () => {
    await setLanguage("zh-CN");
    const runtime = await testRuntime();
    const human = runtime.seed.identity.actors[0]!;
    seedWorkItems(runtime, [
      workItem(human, {
        goal_id: "goal-release",
        goal_title: "Release goal",
        id: "workitem-zh-labels",
        title: "Publish release notes",
      }),
    ]);

    renderPage(runtime, "/t/tenant-northstar/dashboard?view=board");

    expect(
      await screen.findByRole("link", {
        name: "\u67e5\u770b Publish release notes \u7684\u8fdb\u5c55\u8bb0\u5f55",
      }),
    ).toBeVisible();
    expect(
      screen.getByRole("link", {
        name: "\u67e5\u770b\u76ee\u6807 Release goal",
      }),
    ).toBeVisible();
    await setLanguage("en");
  });

  it("says when Another Me created a Work Item under the Human's rule", async () => {
    const runtime = await testRuntime();
    const human = runtime.seed.identity.actors[0]!;
    seedWorkItems(runtime, [
      workItem(human, {
        mandate: {
          owner_actor_id: human.id,
          rule_id: "pr_0000000000000000000000000000000a",
          rule_text: "Client contract changes → remind directly",
          guideline_version: 3,
          event_source: "gmail",
          event_external_id: "thread_1",
          strength: "create_and_delegate",
          revoked: true,
          recorded_at: "2026-07-30T00:00:00Z",
        },
      }),
    ]);

    renderPage(runtime);

    expect(
      await screen.findByText(
        "Created and delegated by Another Me under your rule “Client contract changes → remind directly” · mandate revoked",
      ),
    ).toBeVisible();
  });

  it("filters the complete board only by Room and preserves that filter in deep links", async () => {
    const runtime = await testRuntime();
    const identity = runtime.seed.identity;
    const human = identity.actors[0]!;
    const actors = runtime.seed.actors;
    const agent = actors.find((actor) => actor.id === "actor-codex")!;
    seedWorkItems(runtime, [
      workItem(human, {
        assignees: [
          {
            actor: agent,
            assigned_at: "2026-07-30T00:00:00Z",
            assigned_by: human,
          },
        ],
        id: "workitem-human",
        origin_room_id: "room-all",
        title: "Human-owned work",
      }),
      workItem(agent, {
        assignees: [
          {
            actor: human,
            assigned_at: "2026-07-30T00:00:00Z",
            assigned_by: human,
          },
        ],
        id: "workitem-agent",
        origin_room_id: "room-gtm-launch",
        title: "Agent-owned work",
      }),
    ]);

    renderPage(runtime);
    await screen.findByText("Human-owned work");

    expect(screen.queryByLabelText("Creator")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Assignee")).not.toBeInTheDocument();
    fireEvent.click(screen.getByLabelText("Room"));
    fireEvent.click(await screen.findByRole("option", { name: "#gtm-launch" }));

    expect(screen.getByText("Agent-owned work")).toBeVisible();
    expect(screen.queryByText("Human-owned work")).not.toBeInTheDocument();
    expect(screen.getByTestId("location")).toHaveTextContent(
      "/t/tenant-northstar/dashboard?room=room-gtm-launch",
    );

    expect(await findWorkItemCard("Agent-owned work")).toHaveAttribute(
      "href",
      "/t/tenant-northstar/dashboard/workitem-agent?room=room-gtm-launch",
    );
    expect(screen.getByLabelText("Room")).toHaveValue("room-gtm-launch");
  });

  it("filters the board by priority and execution state", async () => {
    const runtime = await testRuntime();
    const identity = runtime.seed.identity;
    const human = identity.actors[0]!;
    seedWorkItems(runtime, [
      workItem(human, {
        id: "workitem-high",
        priority: "high",
        title: "High priority work",
      }),
      workItem(human, {
        id: "workitem-low",
        priority: "low",
        title: "Low priority work",
      }),
      workItem(human, {
        id: "workitem-running",
        priority: "high",
        task_execution: taskExecution("running"),
        title: "Running work",
      }),
    ]);

    renderPage(runtime);
    await screen.findByText("High priority work");

    fireEvent.click(screen.getByLabelText("Priority"));
    fireEvent.click(await screen.findByRole("option", { name: "High" }));

    await waitFor(() =>
      expect(screen.queryByText("Low priority work")).not.toBeInTheDocument(),
    );
    expect(screen.getByText("High priority work")).toBeVisible();
    expect(screen.getByText("Running work")).toBeVisible();
    expect(screen.getByTestId("location")).toHaveTextContent(
      "/t/tenant-northstar/dashboard?priority=high",
    );

    fireEvent.click(screen.getByLabelText("Execution"));
    fireEvent.click(
      await screen.findByRole("option", { name: "Agent running" }),
    );

    await waitFor(() =>
      expect(screen.queryByText("High priority work")).not.toBeInTheDocument(),
    );
    expect(screen.getByText("Running work")).toBeVisible();
    expect(screen.getByTestId("location")).toHaveTextContent(
      "?priority=high&execution=running",
    );
  });

  it("filters by assignment and includes archived Work Items on request", async () => {
    const runtime = await testRuntime();
    const identity = runtime.seed.identity;
    const human = identity.actors[0]!;
    const agent = runtime.seed.actors.find(
      (actor) => actor.id === "actor-codex",
    )!;
    seedWorkItems(runtime, [
      workItem(human, {
        assignees: [assignment(human)],
        id: "workitem-mine",
        title: "My work",
      }),
      workItem(human, { id: "workitem-unassigned", title: "Unassigned work" }),
      workItem(human, {
        assignees: [assignment(agent)],
        id: "workitem-agent",
        title: "Agent work",
      }),
      workItem(human, {
        archived_at: "2026-07-30T09:00:00Z",
        id: "workitem-archived",
        title: "Archived work",
      }),
    ]);

    renderPage(runtime);
    await screen.findByText("My work");
    expect(screen.queryByText("Archived work")).not.toBeInTheDocument();

    fireEvent.click(screen.getByLabelText("Assignment"));
    fireEvent.click(await screen.findByRole("option", { name: "Mine" }));

    await waitFor(() =>
      expect(screen.queryByText("Agent work")).not.toBeInTheDocument(),
    );
    expect(screen.getByText("My work")).toBeVisible();
    expect(screen.queryByText("Unassigned work")).not.toBeInTheDocument();
    expect(screen.getByTestId("location")).toHaveTextContent(
      "?assignment=mine",
    );

    fireEvent.click(screen.getByLabelText("Assignment"));
    fireEvent.click(await screen.findByRole("option", { name: "Unassigned" }));

    await waitFor(() =>
      expect(screen.getByText("Unassigned work")).toBeVisible(),
    );
    expect(screen.queryByText("My work")).not.toBeInTheDocument();

    fireEvent.click(screen.getByLabelText("Assignment"));
    fireEvent.click(
      await screen.findByRole("option", { name: "All assignees" }),
    );
    await waitFor(() => expect(screen.getByText("Agent work")).toBeVisible());

    fireEvent.click(screen.getByRole("button", { name: /^More/ }));
    fireEvent.click(screen.getByRole("button", { name: "Archived" }));

    expect(await screen.findByText("Archived work")).toBeVisible();
    expect(screen.getByRole("button", { name: "Archived" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(screen.getByTestId("location")).toHaveTextContent("archived=true");
  });

  it("narrows the board by title words and restores it with Clear", async () => {
    const runtime = await testRuntime();
    const human = runtime.seed.identity.actors[0]!;
    seedWorkItems(runtime, [
      workItem(human, { id: "workitem-plan", title: "Plan the release" }),
      workItem(human, { id: "workitem-budget", title: "Review the budget" }),
    ]);

    renderPage(runtime);
    await screen.findByText("Plan the release");
    const boardView = screen.getByRole("button", {
      name: translate(vm.viewBoard),
    });
    const listView = screen.getByRole("button", {
      name: translate(vm.viewList),
    });
    expect(boardView).toHaveClass("h-7");
    expect(boardView).toHaveClass("focus-visible:ring-ring");
    expect(listView).toHaveClass("h-7");
    expect(listView).toHaveClass("focus-visible:ring-ring");
    const input = screen.getByRole("searchbox", {
      name: translate(m.filterByTitle),
    });

    fireEvent.change(input, { target: { value: "release PLAN" } });

    await waitFor(() =>
      expect(screen.queryByText("Review the budget")).not.toBeInTheDocument(),
    );
    expect(screen.getByText("Plan the release")).toBeVisible();
    expect(screen.getByText("1 of 2 items")).toBeVisible();
    expect(input).toHaveValue("release PLAN");
    expect(screen.getByTestId("location")).toHaveTextContent(
      "/t/tenant-northstar/dashboard?q=release+PLAN",
    );

    const clearTitle = screen.getByRole("button", {
      name: translate(m.clearTitleFilter),
    });
    expect(clearTitle).toHaveClass("size-8");
    expect(clearTitle).toHaveClass("focus-visible:ring-app-focus");
    fireEvent.click(clearTitle);

    await waitFor(() =>
      expect(screen.getByText("Review the budget")).toBeVisible(),
    );
    expect(screen.getByText("2 items")).toBeVisible();
    expect(screen.getByTestId("location")).not.toHaveTextContent("q=");
  });

  it("says when a title query matches nothing and offers one clear step", async () => {
    const runtime = await testRuntime();
    const human = runtime.seed.identity.actors[0]!;
    seedWorkItems(runtime, [
      workItem(human, { id: "workitem-plan", title: "Plan the release" }),
    ]);

    renderPage(runtime);
    await screen.findByText("Plan the release");

    fireEvent.change(
      screen.getByRole("searchbox", { name: "Filter by title" }),
      {
        target: { value: "nothing" },
      },
    );

    const empty = await screen.findByRole("region", {
      name: "No matching items",
    });
    expect(
      within(empty).getByRole("heading", { name: "No matching items" }),
    ).toBeVisible();
    expect(
      within(empty).getByText(/Only Work Item titles are searched\./),
    ).toBeVisible();
    expect(screen.queryByRole("table", { name: "Work Items list" })).toBeNull();

    fireEvent.click(
      within(empty).getByRole("button", { name: "Clear filters" }),
    );

    expect(await screen.findByText("Plan the release")).toBeVisible();
    expect(
      screen.getByRole("table", { name: "Work Items list" }),
    ).toBeVisible();
    expect(
      screen.getByRole("searchbox", { name: "Filter by title" }),
    ).toHaveValue("");
  });

  it("shows No matching items when non-text filters match nothing and clears them", async () => {
    const runtime = await testRuntime();
    const human = runtime.seed.identity.actors[0]!;
    seedWorkItems(runtime, [
      workItem(human, {
        assignees: [assignment(human)],
        id: "workitem-plan",
        origin_room_id: "room-all",
        priority: "high",
        title: "Plan the release",
      }),
    ]);

    renderPage(runtime);
    await screen.findByText("Plan the release");

    fireEvent.click(screen.getByLabelText("Priority"));
    fireEvent.click(await screen.findByRole("option", { name: "Urgent" }));

    const priorityEmpty = await screen.findByRole("region", {
      name: "No matching items",
    });
    expect(
      within(priorityEmpty).getByRole("heading", { name: "No matching items" }),
    ).toBeVisible();
    expect(screen.queryByRole("region", { name: "Todo" })).toBeNull();

    fireEvent.click(
      within(priorityEmpty).getByRole("button", { name: "Clear filters" }),
    );
    expect(await screen.findByText("Plan the release")).toBeVisible();

    fireEvent.click(screen.getByLabelText("Assignment"));
    fireEvent.click(await screen.findByRole("option", { name: "Unassigned" }));

    const assignmentEmpty = await screen.findByRole("region", {
      name: "No matching items",
    });
    expect(assignmentEmpty).toBeVisible();
    fireEvent.click(
      within(assignmentEmpty).getByRole("button", { name: "Clear filters" }),
    );
    expect(await screen.findByText("Plan the release")).toBeVisible();
  });

  it("restores the title query from the URL and ignores descriptions", async () => {
    const runtime = await testRuntime();
    const human = runtime.seed.identity.actors[0]!;
    seedWorkItems(runtime, [
      workItem(human, { id: "workitem-plan", title: "Plan the release" }),
      workItem(human, {
        description: "The release is blocked.",
        id: "workitem-login",
        title: "Fix login failure",
      }),
    ]);

    renderPage(runtime, "/t/tenant-northstar/dashboard?q=release");

    expect(await screen.findByText("Plan the release")).toBeVisible();
    expect(screen.queryByText("Fix login failure")).not.toBeInTheDocument();
    expect(
      screen.getByRole("searchbox", { name: "Filter by title" }),
    ).toHaveValue("release");
    expect(screen.getByTestId("location")).toHaveTextContent("?q=release");
  });

  it("replaces history per keystroke so back stays one step at a time", async () => {
    const runtime = await testRuntime();
    const human = runtime.seed.identity.actors[0]!;
    seedWorkItems(runtime, [
      workItem(human, { id: "workitem-plan", title: "Plan release" }),
    ]);
    renderPage(runtime, "/t/tenant-northstar/dashboard", <BackProbe />);
    await screen.findByText("Plan release");

    const input = screen.getByRole("searchbox", { name: "Filter by title" });
    for (const value of ["p", "pl", "pla", "plan"]) {
      fireEvent.change(input, { target: { value } });
    }
    await waitFor(() =>
      expect(screen.getByTestId("location")).toHaveTextContent("q=plan"),
    );

    fireEvent.click(screen.getByRole("button", { name: /^More/ }));
    fireEvent.click(screen.getByLabelText("Sort"));
    fireEvent.click(
      await screen.findByRole("option", { name: "Newest first" }),
    );
    await waitFor(() =>
      expect(screen.getByLabelText("Sort")).toHaveValue("newest"),
    );

    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    await waitFor(() =>
      expect(screen.getByLabelText("Sort")).toHaveValue("updated"),
    );
    fireEvent.click(screen.getByRole("button", { name: "Back" }));

    expect(
      screen.getByRole("searchbox", { name: "Filter by title" }),
    ).toHaveValue("plan");
    expect(screen.getByTestId("location")).toHaveTextContent("q=plan");
  });

  it("offers Clear filters only when a filter departs from its default", async () => {
    const runtime = await testRuntime();
    const human = runtime.seed.identity.actors[0]!;
    seedWorkItems(runtime, [
      workItem(human, { id: "workitem-plan", title: "Plan release" }),
    ]);
    renderPage(runtime);
    await screen.findByText("Plan release");

    expect(screen.queryByRole("button", { name: "Clear filters" })).toBeNull();

    fireEvent.click(screen.getByLabelText("Priority"));
    fireEvent.click(await screen.findByRole("option", { name: "High" }));
    expect(
      await screen.findByRole("button", { name: "Clear filters" }),
    ).toBeVisible();

    fireEvent.change(
      screen.getByRole("searchbox", { name: "Filter by title" }),
      { target: { value: "plan" } },
    );
    fireEvent.click(screen.getByRole("button", { name: /^More/ }));
    fireEvent.click(screen.getByRole("button", { name: "Archived" }));

    expect(screen.getByRole("button", { name: "Clear filters" })).toBeVisible();
  });

  it("clears every filter back to the default board", async () => {
    const runtime = await testRuntime();
    const human = runtime.seed.identity.actors[0]!;
    seedWorkItems(runtime, [
      workItem(human, { id: "workitem-plan", title: "Plan release" }),
      workItem(human, {
        id: "workitem-build",
        priority: "low",
        title: "Build the release",
      }),
    ]);
    renderPage(
      runtime,
      "/t/tenant-northstar/dashboard?q=release&priority=high&archived=true",
    );
    await screen.findByRole("button", { name: "Clear filters" });

    fireEvent.click(screen.getByRole("button", { name: "Clear filters" }));

    await waitFor(() =>
      expect(screen.getByTestId("location").textContent).toBe(
        "/t/tenant-northstar/dashboard",
      ),
    );
    expect(
      screen.getByRole("searchbox", { name: "Filter by title" }),
    ).toHaveValue("");
    expect(screen.getByLabelText("Priority")).toHaveValue("");
    fireEvent.click(screen.getByRole("button", { name: /^More/ }));
    expect(screen.getByRole("button", { name: "Archived" })).toHaveAttribute(
      "aria-pressed",
      "false",
    );
    expect(screen.queryByRole("button", { name: "Clear filters" })).toBeNull();
  });

  it("clears the Room filter along with every other filter", async () => {
    const runtime = await testRuntime();
    const human = runtime.seed.identity.actors[0]!;
    seedWorkItems(runtime, [
      workItem(human, {
        id: "workitem-plan",
        origin_room_id: "room-gtm-launch",
        title: "Plan release",
      }),
    ]);
    renderPage(
      runtime,
      "/t/tenant-northstar/dashboard?room=room-gtm-launch&priority=high",
    );
    await screen.findByRole("button", { name: "Clear filters" });

    fireEvent.click(screen.getByRole("button", { name: "Clear filters" }));

    await waitFor(() =>
      expect(screen.getByTestId("location").textContent).toBe(
        "/t/tenant-northstar/dashboard",
      ),
    );
    expect(screen.getByLabelText("Room")).toHaveValue("");
    expect(screen.queryByRole("button", { name: "Clear filters" })).toBeNull();
  });

  it("replaces history so Back steps past the cleared filters", async () => {
    const runtime = await testRuntime();
    const human = runtime.seed.identity.actors[0]!;
    seedWorkItems(runtime, [
      workItem(human, { id: "workitem-plan", title: "Plan release" }),
    ]);
    renderPage(runtime, "/t/tenant-northstar/dashboard", <BackProbe />);
    await screen.findByText("Plan release");

    const input = screen.getByRole("searchbox", { name: "Filter by title" });
    fireEvent.change(input, { target: { value: "release" } });
    await waitFor(() =>
      expect(screen.getByTestId("location")).toHaveTextContent("q=release"),
    );
    fireEvent.click(screen.getByRole("button", { name: /^More/ }));
    fireEvent.click(screen.getByLabelText("Sort"));
    fireEvent.click(
      await screen.findByRole("option", { name: "Newest first" }),
    );
    await waitFor(() =>
      expect(screen.getByLabelText("Sort")).toHaveValue("newest"),
    );

    fireEvent.click(screen.getByRole("button", { name: "Clear filters" }));

    // The sort is not a filter, so clearing leaves it and its pushed entry.
    await waitFor(() =>
      expect(screen.getByTestId("location").textContent).toBe(
        "/t/tenant-northstar/dashboard?sort=newest",
      ),
    );
    fireEvent.click(screen.getByRole("button", { name: "Back" }));

    await waitFor(() =>
      expect(screen.getByTestId("location").textContent).toBe(
        "/t/tenant-northstar/dashboard?q=release",
      ),
    );
  });

  it("keeps Dashboard filters in Work Item deep links", async () => {
    const runtime = await testRuntime();
    const identity = runtime.seed.identity;
    const human = identity.actors[0]!;
    seedWorkItems(runtime, [
      workItem(human, {
        id: "workitem-high",
        priority: "high",
        title: "High priority work",
      }),
      workItem(human, {
        id: "workitem-low",
        priority: "low",
        title: "Low priority work",
      }),
    ]);

    renderPage(runtime);
    await screen.findByText("High priority work");
    fireEvent.click(screen.getByLabelText("Priority"));
    fireEvent.click(await screen.findByRole("option", { name: "High" }));
    await waitFor(() =>
      expect(screen.queryByText("Low priority work")).not.toBeInTheDocument(),
    );

    expect(await findWorkItemCard("High priority work")).toHaveAttribute(
      "href",
      "/t/tenant-northstar/dashboard/workitem-high?priority=high",
    );
    expect(screen.getByLabelText("Priority")).toHaveValue("high");
  });

  it("ignores legacy actor filters and drops them from Work Item deep links", async () => {
    const runtime = await testRuntime();
    const identity = runtime.seed.identity;
    const human = identity.actors[0]!;
    const actors = runtime.seed.actors;
    const agent = actors.find((actor) => actor.id === "actor-codex")!;
    seedWorkItems(runtime, [
      workItem(human, {
        assignees: [
          {
            actor: agent,
            assigned_at: "2026-07-30T00:00:00Z",
            assigned_by: human,
          },
        ],
        id: "workitem-human",
        origin_room_id: "room-all",
        title: "Human-created work",
      }),
      workItem(agent, {
        assignees: [
          {
            actor: human,
            assigned_at: "2026-07-30T00:00:00Z",
            assigned_by: human,
          },
        ],
        id: "workitem-agent",
        origin_room_id: "room-gtm-launch",
        title: "Agent-created work",
      }),
    ]);

    renderPage(
      runtime,
      "/t/tenant-northstar/dashboard?creator=missing-creator&assignee=missing-assignee&room=room-all",
    );
    await screen.findByText("Human-created work");

    expect(screen.queryByLabelText("Creator")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Assignee")).not.toBeInTheDocument();
    expect(screen.getByLabelText("Room")).toHaveValue("room-all");
    expect(screen.getByText("1 of 2 items")).toBeVisible();
    expect(screen.getByText("Human-created work")).toBeVisible();
    expect(screen.queryByText("Agent-created work")).not.toBeInTheDocument();

    expect(await findWorkItemCard("Human-created work")).toHaveAttribute(
      "href",
      "/t/tenant-northstar/dashboard/workitem-human?room=room-all",
    );
  });

  it("reuses the Dashboard deep link and focuses the highlighted Work Item", async () => {
    const runtime = await testRuntime();
    const identity = runtime.seed.identity;
    const human = identity.actors[0]!;
    seedWorkItems(runtime, [
      workItem(human, { id: "workitem-focus", title: "Focused work" }),
    ]);

    renderPage(runtime, "/t/tenant-northstar/dashboard/workitem-focus");

    const focused = await findWorkItemCard("Focused work");
    expect(screen.getByRole("heading", { name: "Tasks" })).toBeVisible();
    expect(focused).toHaveAttribute("aria-current", "location");
    expect(focused).toHaveFocus();
  });

  it("keeps newer Dashboard state when a focused detail response is stale", async () => {
    const runtime = await testRuntime();
    const identity = runtime.seed.identity;
    const human = identity.actors[0]!;
    const current = workItem(human, {
      id: "workitem-focus",
      resolution: "completed",
      state: "resolved",
      title: "Current completed work",
      version: 2,
    });
    seedWorkItems(runtime, [current]);
    runtime.server.on("GET", WORK_ITEM_PATH, () =>
      workItem(human, {
        id: current.id,
        state: "open",
        title: "Stale open work",
        version: 1,
      }),
    );

    renderPage(
      runtime,
      "/t/tenant-northstar/dashboard/workitem-focus?view=board",
    );

    const done = await screen.findByRole("region", { name: "Done" });
    expect(within(done).getByText("Current completed work")).toBeVisible();
    expect(screen.queryByText("Stale open work")).not.toBeInTheDocument();
  });

  it("loads a deep-linked archived Work Item that is absent from the default list", async () => {
    const runtime = await testRuntime();
    const identity = runtime.seed.identity;
    const human = identity.actors[0]!;
    const focusedItem = workItem(human, {
      archived_at: "2026-07-30T09:00:00Z",
      id: "workitem-archived",
      title: "Archived focused work",
    });
    seedWorkItems(runtime, []);
    runtime.server.on("GET", WORK_ITEM_PATH, () => focusedItem);

    renderPage(runtime, "/t/tenant-northstar/dashboard/workitem-archived");

    const focused = await screen.findByRole("link", {
      name: /Archived focused work/,
    });
    expect(focused).toHaveAttribute("aria-current", "location");
    expect(focused).toHaveFocus();
    expect(screen.getByText("1 item")).toBeVisible();
  });

  it("focuses a deep-linked Work Item after Dashboard data arrives", async () => {
    const runtime = await testRuntime();
    const identity = runtime.seed.identity;
    const human = identity.actors[0]!;
    const page = deferred<TeamHubWorkItemPage>();
    seedWorkItems(runtime, []);
    runtime.server
      .on("GET", WORK_ITEM_PATH, () =>
        workItem(human, {
          id: "workitem-delayed",
          title: "Delayed work",
        }),
      )
      .on("GET", WORK_ITEMS_PATH, () => page.promise);

    renderPage(runtime, "/t/tenant-northstar/dashboard/workitem-delayed");
    expect(
      await screen.findByRole("status", { name: "Loading Tasks" }),
    ).toBeVisible();

    await act(async () => {
      page.resolve({
        items: [
          workItem(human, {
            id: "workitem-delayed",
            title: "Delayed work",
          }),
        ],
        page: { has_more: false },
      });
    });

    const focused = await findWorkItemCard("Delayed work");
    expect(focused).toHaveAttribute("aria-current", "location");
    expect(focused).toHaveFocus();
  });

  it("keeps Closed records recoverable when the column is collapsed", async () => {
    const runtime = await testRuntime();
    const identity = runtime.seed.identity;
    const human = identity.actors[0]!;
    seedWorkItems(runtime, [
      workItem(human, {
        resolution: "duplicate",
        state: "resolved",
        title: "Duplicate work",
      }),
    ]);

    renderPage(runtime, "/t/tenant-northstar/dashboard?view=board");
    fireEvent.click(await screen.findByRole("tab", { name: /^Completed/ }));
    await screen.findByText("Duplicate work");

    fireEvent.click(screen.getByRole("button", { name: "Collapse closed" }));
    expect(screen.queryByText("Duplicate work")).not.toBeInTheDocument();
    expect(
      within(screen.getByRole("region", { name: "Closed" })).getByText("1"),
    ).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: "Expand closed" }));
    expect(screen.getByText("Duplicate work")).toBeVisible();
  });

  it("shows an explicit empty state with subcopy and New issue CTA for a Tenant without Work Items", async () => {
    const runtime = await testRuntime();
    seedWorkItems(runtime, []);

    renderPage(runtime);

    const heading = await screen.findByRole("heading", {
      name: "No Work Items yet",
    });
    expect(heading).toBeVisible();
    const emptySection = heading.closest("section")!;
    expect(
      within(emptySection).getByText(/Create your first issue to get started/),
    ).toBeVisible();
    fireEvent.click(
      within(emptySection).getByRole("button", { name: "New issue" }),
    );
    expect(
      await screen.findByRole("dialog", { name: "New issue" }),
    ).toBeVisible();
    expect(screen.getByText("0 items")).toBeVisible();
  });

  it("shows an accessible Dashboard loading state", async () => {
    const runtime = await testRuntime();
    seedWorkItems(runtime, []);
    runtime.server.on(
      "GET",
      WORK_ITEMS_PATH,
      () => new Promise(() => undefined),
    );

    renderPage(runtime);

    expect(
      await screen.findByRole("status", { name: "Loading Tasks" }),
    ).toBeVisible();
  });

  it("keeps a failed Dashboard query visible and retries it", async () => {
    const runtime = await testRuntime();
    const identity = runtime.seed.identity;
    const human = identity.actors[0]!;
    seedWorkItems(runtime, []);
    const list = vi
      .fn<TestRouteHandler>()
      .mockReturnValueOnce(
        teamHubErrorResponse(
          503,
          "TEAMHUB_UNAVAILABLE",
          "TeamHub could not load Work Items.",
        ),
      )
      .mockReturnValueOnce({
        items: [workItem(human, { title: "Recovered work" })],
        page: { has_more: false },
      });
    runtime.server.on("GET", WORK_ITEMS_PATH, list);

    renderPage(runtime);

    expect(
      await screen.findByRole("heading", { name: "Tasks unavailable" }),
    ).toBeVisible();
    expect(
      screen.getByText("TeamHub could not load Work Items."),
    ).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));

    expect(await screen.findByText("Recovered work")).toBeVisible();
    expect(list).toHaveBeenCalledTimes(2);
  });

  it("disables retry while a failed focused detail is refetching", async () => {
    const runtime = await testRuntime();
    const identity = runtime.seed.identity;
    const human = identity.actors[0]!;
    const item = workItem(human, { id: "workitem-focus" });
    const retry = deferred<TeamHubWorkItem>();
    seedWorkItems(runtime, [item]);
    const get = vi
      .fn<TestRouteHandler>()
      .mockReturnValueOnce(item)
      .mockReturnValueOnce(
        teamHubErrorResponse(
          503,
          "TEAMHUB_UNAVAILABLE",
          "TeamHub could not load the focused Work Item.",
        ),
      )
      .mockReturnValueOnce(retry.promise);
    runtime.server.on("GET", WORK_ITEM_PATH, get);
    const queryClient = renderPage(
      runtime,
      "/t/tenant-northstar/dashboard/workitem-focus",
    );
    await findWorkItemCard("Fix login failure");
    await act(async () => {
      await queryClient.invalidateQueries({
        queryKey: tenantWorkItemTargetQueryKey(
          "tenant-northstar",
          "workitem-focus",
        ),
      });
    });
    await screen.findByText("TeamHub could not load the focused Work Item.");

    fireEvent.click(screen.getByRole("button", { name: "Try again" }));

    const tryingAgain = await screen.findByRole("button", {
      name: "Trying again…",
    });
    expect(tryingAgain).toBeDisabled();
    await act(async () => retry.resolve(item));
    expect(await findWorkItemCard("Fix login failure")).toBeVisible();
    expect(get).toHaveBeenCalledTimes(3);
  });

  it("distinguishes a forbidden Dashboard from a transport failure", async () => {
    const runtime = await testRuntime();
    seedWorkItems(runtime, []);
    runtime.server.on("GET", WORK_ITEMS_PATH, () =>
      teamHubErrorResponse(
        403,
        "FORBIDDEN",
        "This Tenant Dashboard is not available to you.",
      ),
    );

    renderPage(runtime);

    expect(
      await screen.findByRole("heading", { name: "Access denied" }),
    ).toBeVisible();
    expect(
      screen.getByText("This Tenant Dashboard is not available to you."),
    ).toBeVisible();
  });

  it("keeps the chosen order in the URL", async () => {
    const runtime = await testRuntime();
    const human = runtime.seed.identity.actors[0]!;
    seedWorkItems(runtime, [
      workItem(human, { id: "workitem-todo", title: "Plan release" }),
    ]);
    renderPage(runtime);
    await screen.findByText("Plan release");

    fireEvent.click(screen.getByRole("button", { name: /^More/ }));
    expect(screen.getByLabelText("Sort")).toHaveValue("updated");
    fireEvent.click(screen.getByLabelText("Sort"));
    fireEvent.click(await screen.findByRole("option", { name: "Most urgent" }));

    await waitFor(() =>
      expect(screen.getByTestId("location")).toHaveTextContent(
        "/t/tenant-northstar/dashboard?sort=priority",
      ),
    );
    expect(screen.getByLabelText("Sort")).toHaveValue("priority");
  });

  it("restores the previous order on back", async () => {
    const runtime = await testRuntime();
    const human = runtime.seed.identity.actors[0]!;
    seedWorkItems(runtime, [
      workItem(human, { id: "workitem-todo", title: "Plan release" }),
    ]);
    renderPage(runtime, "/t/tenant-northstar/dashboard", <BackProbe />);
    await screen.findByText("Plan release");

    fireEvent.click(screen.getByRole("button", { name: /^More/ }));
    fireEvent.click(screen.getByLabelText("Sort"));
    fireEvent.click(
      await screen.findByRole("option", { name: "Newest first" }),
    );
    await waitFor(() =>
      expect(screen.getByLabelText("Sort")).toHaveValue("newest"),
    );

    fireEvent.click(screen.getByRole("button", { name: "Back" }));

    await waitFor(() =>
      expect(screen.getByTestId("location")).not.toHaveTextContent("sort="),
    );
    expect(screen.getByLabelText("Sort")).toHaveValue("updated");
  });

  it("renders cards in the chosen order inside each column", async () => {
    const runtime = await testRuntime();
    const human = runtime.seed.identity.actors[0]!;
    seedWorkItems(runtime, [
      workItem(human, {
        id: "workitem-low",
        priority: "low",
        title: "Low priority work",
      }),
      workItem(human, {
        id: "workitem-urgent",
        priority: "urgent",
        title: "Urgent work",
      }),
      workItem(human, {
        id: "workitem-high",
        priority: "high",
        title: "High priority work",
      }),
    ]);
    renderPage(
      runtime,
      "/t/tenant-northstar/dashboard?sort=priority&view=board",
    );

    const todo = await screen.findByRole("region", { name: "Todo" });
    await waitFor(() =>
      expect(
        within(todo)
          .getAllByRole("link")
          .filter((card) => card.hasAttribute("data-work-item-id"))
          .map((card) => card.getAttribute("data-work-item-id")),
      ).toEqual(["workitem-urgent", "workitem-high", "workitem-low"]),
    );
  });

  it("exports the filtered and sorted board as CSV", async () => {
    const runtime = await testRuntime();
    const human = runtime.seed.identity.actors[0]!;
    seedWorkItems(runtime, [
      workItem(human, {
        assignees: [assignment(human)],
        id: "workitem-plan",
        priority: "low",
        title: "Release plan",
      }),
      workItem(human, {
        id: "workitem-build",
        origin_room_id: "room-all",
        priority: "urgent",
        title: "Release build",
      }),
      workItem(human, {
        id: "workitem-ship",
        state: "in_progress",
        title: "Release ship",
      }),
      workItem(human, { id: "workitem-noise", title: "Unrelated work" }),
    ]);
    renderPage(runtime);
    await screen.findByText("Release plan");

    fireEvent.change(
      screen.getByRole("searchbox", { name: "Filter by title" }),
      { target: { value: "release" } },
    );
    fireEvent.click(screen.getByRole("button", { name: /^More/ }));
    fireEvent.click(screen.getByLabelText("Sort"));
    fireEvent.click(await screen.findByRole("option", { name: "Most urgent" }));
    await waitFor(() =>
      expect(screen.queryByText("Unrelated work")).not.toBeInTheDocument(),
    );

    fireEvent.click(screen.getByRole("button", { name: "Export & share" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Export CSV" }));

    expect(download.triggerArtifactDownload).toHaveBeenCalledOnce();
    const [blob] = download.triggerArtifactDownload.mock.calls[0] as [
      Blob,
      string,
    ];
    const origin = window.location.origin;
    expect(await blob.text()).toBe(
      [
        "Title,Status,Priority,Assignees,Source Room,Updated,URL",
        `Release build,Todo,Urgent,,#all,2026-07-30T00:00:00Z,${origin}/t/tenant-northstar/dashboard/workitem-build`,
        `Release plan,Todo,Low,${human.display_name},No source room,2026-07-30T00:00:00Z,${origin}/t/tenant-northstar/dashboard/workitem-plan`,
        `Release ship,In progress,High,,No source room,2026-07-30T00:00:00Z,${origin}/t/tenant-northstar/dashboard/workitem-ship`,
        "",
      ].join("\n"),
    );
  });

  it("offers no CSV export for a board with no cards", async () => {
    const runtime = await testRuntime();
    seedWorkItems(runtime, []);

    renderPage(runtime);

    expect(await screen.findByText("No Work Items yet")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Export & share" }));
    const exportItem = screen.getByRole("menuitem", { name: "Export CSV" });
    expect(exportItem).toBeDisabled();
    fireEvent.click(exportItem);
    expect(download.triggerArtifactDownload).not.toHaveBeenCalled();
  });

  it("uses an adaptive auto-rail grid on desktop and a populated-first mobile column switcher", async () => {
    const runtime = await testRuntime();
    const human = runtime.seed.identity.actors[0]!;
    seedWorkItems(runtime, [
      workItem(human, {
        id: "workitem-grid-1",
        title: "Check board grid",
      }),
      workItem(human, {
        id: "workitem-grid-2",
        state: "in_progress",
        title: "Active item",
      }),
      workItem(human, {
        id: "workitem-grid-3",
        state: "waiting",
        title: "Paused on CI",
        wait_reason: "Waiting for checks",
      }),
    ]);

    renderPage(runtime, "/t/tenant-northstar/dashboard?view=board");

    expect(await screen.findByText("Check board grid")).toBeVisible();
    const activeGrid = document.querySelector<HTMLElement>(
      ".work-items-board-grid",
    );
    expect(activeGrid).not.toBeNull();
    expect(activeGrid?.style.getPropertyValue("--board-cols")).toBe(
      "minmax(300px, 1fr) minmax(300px, 1fr) minmax(300px, 1fr)",
    );

    fireEvent.click(screen.getByRole("tab", { name: /^All/ }));
    const grid = document.querySelector<HTMLElement>(".work-items-board-grid");
    // Empty Done and Closed columns automatically collapse into 48px vertical rails.
    expect(grid?.style.getPropertyValue("--board-cols")).toBe(
      "minmax(300px, 1fr) minmax(300px, 1fr) minmax(300px, 1fr) 48px 48px",
    );

    const columnTabs = screen.getByRole("tablist", { name: "Board columns" });
    const todoTab = within(columnTabs).getByRole("tab", {
      name: /Todo.*\(1\)/u,
    });
    const inProgressTab = within(columnTabs).getByRole("tab", {
      name: /In progress.*\(1\)/u,
    });
    const waitingTab = within(columnTabs).getByRole("tab", {
      name: /Waiting.*\(1\)/u,
    });
    // Narrow screens prefer populated Waiting / In progress first.
    expect(waitingTab).toHaveAttribute("aria-selected", "true");
    expect(todoTab).toHaveAttribute("aria-selected", "false");
    expect(inProgressTab).toHaveAttribute("aria-selected", "false");

    const waitingColumn = screen.getByRole("region", { name: "Waiting" });
    const inProgressColumn = screen.getByRole("region", {
      name: "In progress",
    });
    expect(waitingColumn.className.split(/\s+/)).toContain("flex");
    expect(waitingColumn.className.split(/\s+/)).not.toContain("hidden");
    expect(inProgressColumn.className.split(/\s+/)).toContain("hidden");
    expect(inProgressColumn.className.split(/\s+/)).toContain("md:flex");
    expect(inProgressColumn.className.split(/\s+/)).not.toContain("flex");

    fireEvent.click(inProgressTab);
    expect(inProgressTab).toHaveAttribute("aria-selected", "true");
    expect(inProgressColumn.className.split(/\s+/)).toContain("flex");
    expect(inProgressColumn.className.split(/\s+/)).not.toContain("hidden");
    expect(waitingColumn.className.split(/\s+/)).toContain("hidden");
  });

  it("differentiates Urgent and High priority badges semantically and styles Read side by side as a compact button", async () => {
    const runtime = await testRuntime();
    const human = runtime.seed.identity.actors[0]!;
    seedWorkItems(runtime, [
      workItem(human, {
        id: "workitem-urgent",
        priority: "urgent",
        title: "Outage fix",
      }),
      workItem(human, {
        id: "workitem-high",
        priority: "high",
        title: "Release blocker",
      }),
      workItem(human, {
        id: "workitem-low",
        priority: "low",
        title: "Backlog cleanup",
      }),
    ]);

    renderPage(runtime, "/t/tenant-northstar/dashboard?view=board");

    const urgentCard = await findWorkItemCard("Outage fix");
    const urgentBadge = within(urgentCard).getByText("Urgent");
    expect(urgentBadge).toHaveAttribute("data-priority", "urgent");
    expect(urgentBadge).toHaveClass(
      "bg-(--app-status-danger-surface)",
      "text-(--app-status-danger-text)",
    );
    expect(urgentBadge).not.toHaveClass("work-item-priority");

    const highCard = await findWorkItemCard("Release blocker");
    const highBadge = within(highCard).getByText("High");
    expect(highBadge).toHaveAttribute("data-priority", "high");
    expect(highBadge).toHaveClass(
      "bg-(--app-status-warning-surface)",
      "text-(--app-status-warning-text)",
    );
    expect(highBadge).not.toHaveClass("work-item-priority");

    const lowCard = await findWorkItemCard("Backlog cleanup");
    const lowBadge = within(lowCard).getByText("Low");
    expect(lowBadge).toHaveAttribute("data-priority", "low");
    expect(lowBadge).toHaveClass("text-app-muted");

    fireEvent.click(
      screen.getByRole("checkbox", {
        name: translate(vm.selectItem, { title: "Outage fix" }),
      }),
    );
    fireEvent.click(
      screen.getByRole("checkbox", {
        name: translate(vm.selectItem, { title: "Release blocker" }),
      }),
    );
    const compareLink = screen.getByRole("link", { name: "Read side by side" });
    expect(compareLink).toHaveClass("ui-button-compact");
  });

  it("places sm:hidden on a wrapper around the mobile Filters pill so desktop hides it cleanly", async () => {
    const runtime = await testRuntime();
    const human = runtime.seed.identity.actors[0]!;
    seedWorkItems(runtime, [
      workItem(human, { title: "Desktop filter check" }),
    ]);

    renderPage(runtime);
    await screen.findByText("Desktop filter check");

    const filtersToggle = screen.getByRole("button", { name: "Filters" });
    expect(filtersToggle).toHaveClass("select-pill");
    expect(filtersToggle).not.toHaveClass("sm:hidden");
    expect(filtersToggle.parentElement).toHaveClass("sm:hidden");
    expect(filtersToggle.parentElement).not.toHaveClass("select-pill");
  });

  it("paginates Completed items by 25 and confirms before archiving all completed items with Undo", async () => {
    const runtime = await testRuntime();
    const human = runtime.seed.identity.actors[0]!;
    const completedItems: TeamHubWorkItem[] = Array.from(
      { length: 28 },
      (_, index) =>
        workItem(human, {
          id: `workitem-done-${index + 1}`,
          number: index + 1,
          resolution: "completed",
          state: "resolved",
          title: `Completed job ${index + 1}`,
          updated_at: `2026-07-30T00:${String(index).padStart(2, "0")}:00Z`,
          version: 1,
        }),
    );
    const activeItem = workItem(human, {
      id: "workitem-live",
      number: 99,
      state: "in_progress",
      task_execution: taskExecution("running"),
      title: "Live running job",
    });
    seedWorkItems(runtime, [activeItem, ...completedItems]);

    const archivedIds: string[] = [];
    const unarchivedIds: string[] = [];
    runtime.server
      .on("POST", "/v0/work-items/{workItemId}/archive", ({ params }) => {
        const workItemId = params.workItemId!;
        archivedIds.push(workItemId);
        const found = runtime.seed.workItems.find(
          (item) => item.id === workItemId,
        )!;
        const updated: TeamHubWorkItem = {
          ...found,
          archived_at: "2026-07-30T12:00:00Z",
          version: found.version + 1,
        };
        runtime.seed.workItems = runtime.seed.workItems.map((item) =>
          item.id === updated.id ? updated : item,
        );
        return updated;
      })
      .on("POST", "/v0/work-items/{workItemId}/unarchive", ({ params }) => {
        const workItemId = params.workItemId!;
        unarchivedIds.push(workItemId);
        const found = runtime.seed.workItems.find(
          (item) => item.id === workItemId,
        )!;
        const updated: TeamHubWorkItem = {
          ...found,
          archived_at: undefined,
          version: found.version + 1,
        };
        runtime.seed.workItems = runtime.seed.workItems.map((item) =>
          item.id === updated.id ? updated : item,
        );
        return updated;
      });

    renderPage(runtime);
    expect(await screen.findByText("Live running job")).toBeVisible();
    // Active List view shows only the latest 5 in the Recently completed preview, not older items.
    const recentPreview = screen.getByTestId("recently-completed-preview");
    expect(within(recentPreview).getByText("Completed job 28")).toBeVisible();
    expect(screen.queryByText("Completed job 1")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("tab", { name: /Completed.*\(28\)/ }));
    expect(await screen.findByText("Completed job 28")).toBeVisible();
    // 28 completed items render 25 initially with a Show more (3) button.
    const showMore = screen.getByRole("button", { name: "Show more (3)" });
    expect(showMore).toBeVisible();
    fireEvent.click(showMore);
    expect(await screen.findByText("Completed job 1")).toBeVisible();

    // Archive completed opens a confirmation dialog before mutating anything.
    fireEvent.click(
      screen.getByRole("button", { name: "Archive completed (28)" }),
    );
    const confirmDialog = await screen.findByRole("dialog", {
      name: "Archive 28 items?",
    });
    expect(archivedIds).toHaveLength(0);
    fireEvent.click(
      within(confirmDialog).getByRole("button", { name: "Archive" }),
    );

    await waitFor(() => expect(archivedIds).toHaveLength(28));
    expect(await screen.findByText("Archived 28 items.")).toBeVisible();

    // Undo restores all archived completed items.
    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    await waitFor(() => expect(unarchivedIds).toHaveLength(28));
    expect(await screen.findByText("Restored 28 items.")).toBeVisible();
  });

  it("offers safe batch Mark all complete with confirmation and Undo for stopped or failed delegated tasks", async () => {
    const runtime = await testRuntime();
    const human = runtime.seed.identity.actors[0]!;
    const stoppedTask = workItem(human, {
      id: "workitem-stopped",
      kind: "task",
      number: 10,
      state: "in_progress",
      task_execution: taskExecution("canceled"),
      title: "Stopped background task",
      version: 2,
    });
    const failedTask = workItem(human, {
      id: "workitem-failed",
      kind: "task",
      number: 11,
      state: "in_progress",
      task_execution: taskExecution("failed"),
      title: "Failed background task",
      version: 3,
    });
    const runningTask = workItem(human, {
      id: "workitem-running",
      kind: "task",
      number: 12,
      state: "in_progress",
      task_execution: taskExecution("running"),
      title: "Active background task",
      version: 1,
    });
    seedWorkItems(runtime, [stoppedTask, failedTask, runningTask]);

    const transitions: Array<{ id: string; state: string }> = [];
    runtime.server.on(
      "POST",
      "/v0/work-items/{workItemId}/transitions",
      ({ body, params }) => {
        const workItemId = params.workItemId!;
        const payload = body as {
          resolution?: TeamHubWorkItem["resolution"];
          state: TeamHubWorkItem["state"];
        };
        transitions.push({ id: workItemId, state: payload.state });
        const found = runtime.seed.workItems.find(
          (item) => item.id === workItemId,
        )!;
        const updated: TeamHubWorkItem = {
          ...found,
          resolution:
            payload.state === "resolved" ? payload.resolution : undefined,
          state: payload.state,
          version: found.version + 1,
        };
        runtime.seed.workItems = runtime.seed.workItems.map((item) =>
          item.id === updated.id ? updated : item,
        );
        return updated;
      },
    );

    renderPage(runtime);
    const banner = await screen.findByTestId("stale-tasks-cleanup-banner");
    expect(banner).toHaveTextContent(
      "2 stopped or failed tasks are still open.",
    );

    fireEvent.click(
      within(banner).getByRole("button", { name: "Mark all complete" }),
    );
    const dialog = await screen.findByRole("dialog", {
      name: "Mark 2 items complete?",
    });
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Mark all complete" }),
    );

    await waitFor(() => expect(transitions).toHaveLength(2));
    expect(transitions).toEqual(
      expect.arrayContaining([
        { id: "workitem-stopped", state: "resolved" },
        { id: "workitem-failed", state: "resolved" },
      ]),
    );
    expect(await screen.findByText("Marked 2 items complete.")).toBeVisible();

    // Undo transitions the managed tasks back to in_progress.
    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    await waitFor(() => expect(transitions).toHaveLength(4));
    expect(transitions.slice(2)).toEqual(
      expect.arrayContaining([
        { id: "workitem-stopped", state: "in_progress" },
        { id: "workitem-failed", state: "in_progress" },
      ]),
    );
  });

  it("uses singular grammar in batch confirmation title when resolving a single stale task", async () => {
    const runtime = await testRuntime();
    const human = runtime.seed.identity.actors[0]!;
    const stoppedTask = workItem(human, {
      id: "workitem-single-stopped",
      kind: "task",
      number: 511,
      state: "in_progress",
      task_execution: taskExecution("canceled"),
      title: "Single stopped task",
      version: 2,
    });
    seedWorkItems(runtime, [stoppedTask]);

    renderPage(runtime);
    const banner = await screen.findByTestId("stale-tasks-cleanup-banner");
    fireEvent.click(
      within(banner).getByRole("button", { name: "Mark all complete" }),
    );
    expect(
      await screen.findByRole("dialog", { name: "Mark 1 item complete?" }),
    ).toBeVisible();
  });
});

async function testRuntime() {
  const runtime = createTestTeamHubRuntime();

  return runtime;
}

function renderPage(
  runtime: ReturnType<typeof createTestTeamHubRuntime>,
  initialEntry = "/t/tenant-northstar/dashboard",
  extra?: ReactNode,
) {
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
            <LocationProbe />
            {extra}
          </Suspense>
        </MemoryRouter>
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );
  return queryClient;
}

/** A stand-in for the browser's back button inside MemoryRouter. */
function BackProbe() {
  const navigate = useNavigate();
  return (
    <button onClick={() => void navigate(-1)} type="button">
      Back
    </button>
  );
}

function LocationProbe() {
  const location = useLocation();
  return (
    <output data-testid="location">
      {location.pathname}
      {location.search}
    </output>
  );
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

function workItem(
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

const WORK_ITEMS_PATH = "/v0/tenants/{tenantId}/work-items";
const WORK_ITEM_PATH = "/v0/work-items/{workItemId}";

function assignment(
  actor: TeamHubWorkItem["created_by"],
): TeamHubWorkItem["assignees"][number] {
  return {
    actor,
    assigned_at: "2026-07-30T00:00:00Z",
    assigned_by: actor,
  };
}

function taskExecution(
  status: NonNullable<TeamHubWorkItem["task_execution"]>["status"],
): NonNullable<TeamHubWorkItem["task_execution"]> {
  return {
    control_revision: 0,
    control_settled_revision: 0,
    desired_control: "run",
    execution_revision: 1,
    execution_updated_at: "2026-07-30T00:00:00Z",
    generation: 1,
    pending_control: false,
    status,
  };
}

/** Serves these Work Items from the test server. */
function seedWorkItems(runtime: TestTeamHubRuntime, items: TeamHubWorkItem[]) {
  runtime.seed.workItems = items;
}

async function findWorkItemCard(title: string): Promise<HTMLAnchorElement> {
  const escapedTitle = title.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  const links = await screen.findAllByRole("link", {
    name: new RegExp(escapedTitle, "u"),
  });
  const card = links.find((link) => link.hasAttribute("data-work-item-id"));
  if (!(card instanceof HTMLAnchorElement)) {
    throw new Error(`Work Item card not found for ${title}`);
  }
  return card;
}
