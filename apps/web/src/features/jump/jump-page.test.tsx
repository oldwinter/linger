import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { defineGlobalProperty } from "@/test/global-properties";

import { JumpPage } from "@/features/jump/jump-page";
import { InterfaceContext } from "@/features/rooms/interface-mode/workspace-context";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubMemoryEntry } from "@/features/teamhub/teamhub-types";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";

function meeting(id: string, path: string): TeamHubMemoryEntry {
  return {
    content: "",
    id,
    kind: "meeting",
    meeting: {
      capture_id: `capture-${id}`,
      recording_document_id: "audio",
      recording_filename: "launch.m4a",
      recording_version_id: "audio-v1",
      started_at: "2026-11-12T15:30:00Z",
      summary_ready: true,
      transcript_document_id: "transcript",
      transcript_version_id: "transcript-v1",
    },
    path,
    summary: "",
    title: path,
    updated_at: "2026-11-12T15:30:00Z",
  };
}

function renderJump(options?: {
  readonly initialEntries?: string[];
  readonly historyIdx?: number | null;
}) {
  if (options?.historyIdx !== undefined) {
    window.history.replaceState(
      options.historyIdx === null ? null : { idx: options.historyIdx },
      "",
    );
  }
  const runtime = createTestTeamHubRuntime();
  runtime.server.on("GET", "/v0/tenants/{tenantId}/memory", ({ query }) => ({
    items:
      query.get("kind") === "meeting"
        ? [meeting("meeting-launch", "Meetings/2026/11/12/Meeting 15-30-00")]
        : [],
  }));
  const router = createMemoryRouter(
    [
      { element: <JumpPage />, path: "/t/:tenantId/jump" },
      { element: <p>Workspace rooms</p>, path: "/t/:tenantId/rooms" },
      {
        element: <p>Opened the room</p>,
        path: "/t/:tenantId/rooms/:roomId/chat",
      },
      {
        element: <p>Opened the meeting</p>,
        path: "/t/:tenantId/library/meetings",
      },
    ],
    {
      initialEntries: options?.initialEntries ?? ["/t/tenant-northstar/jump"],
    },
  );
  render(
    <QueryClientProvider client={new QueryClient()}>
      <TeamHubRuntimeProvider runtime={runtime}>
        <RouterProvider router={router} />
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );
  return router;
}

describe("JumpPage", () => {
  afterEach(() => {
    window.history.replaceState(null, "");
  });
  it("opens Another Me, then a meeting, from the same field", async () => {
    const router = renderJump();
    const list = await screen.findByRole("listbox", { name: "Places" });
    expect(
      within(list).getByRole("option", { name: /Another Me/ }),
    ).toHaveAttribute("aria-selected", "true");
    const option = within(list).getByRole("option", { name: /Another Me/ });
    expect(option.tagName).toBe("A");
    expect(option).toHaveAttribute("tabindex", "-1");
    expect(option.querySelector("a,button")).toBeNull();
    fireEvent.click(option);
    expect(router.state.location.pathname).toBe(
      "/t/tenant-northstar/rooms/room-another-me/chat",
    );
    expect(screen.getByText("Opened the room")).toBeVisible();

    await router.navigate("/t/tenant-northstar/jump");
    const field = await screen.findByRole("combobox", {
      name: "Where do you want to go?",
    });
    fireEvent.change(field, { target: { value: "15:30" } });
    const meeting = await screen.findByRole("option", {
      name: /Nov 12, 15:30/,
    });
    expect(screen.queryByRole("option", { name: /Another Me/ })).toBeNull();
    expect(meeting).toHaveAttribute("aria-selected", "true");
    fireEvent.keyDown(field, { key: "Enter" });
    expect(router.state.location.pathname).toBe(
      "/t/tenant-northstar/library/meetings",
    );
    expect(router.state.location.search).toBe("?entry=meeting-launch");
    expect(screen.getByText("Opened the meeting")).toBeVisible();
  });

  it("keeps the active descendant on a focusable option link without nested controls", async () => {
    renderJump();
    const field = await screen.findByRole("combobox", {
      name: "Where do you want to go?",
    });
    const list = await screen.findByRole("listbox", { name: "Places" });
    const option = within(list).getByRole("option", { name: /Another Me/ });

    expect(option).toHaveAttribute("id", "jump-place-room-room-another-me");
    expect(option).toHaveAttribute("tabindex", "-1");
    expect(field).toHaveAttribute(
      "aria-activedescendant",
      "jump-place-room-room-another-me",
    );
    expect(option.tagName).toBe("A");
    expect(option.querySelector("a,button")).toBeNull();

    fireEvent.keyDown(field, { key: "ArrowDown" });
    const next = within(list).getAllByRole("option")[1]!;
    expect(field).toHaveAttribute("aria-activedescendant", next.id);
    fireEvent.keyDown(field, { key: "Enter" });
    expect(screen.getByText("Opened the room")).toBeVisible();
  });

  it("says when nothing matches", async () => {
    renderJump();
    const field = await screen.findByRole("combobox", {
      name: "Where do you want to go?",
    });
    fireEvent.change(field, { target: { value: "no such place" } });
    expect(await screen.findByRole("status")).toHaveTextContent(
      "Nothing matches that.",
    );
  });

  it("navigates back on Escape or Back, scrolls active option into view, and keeps healthy places on partial failure", async () => {
    const runtime = createTestTeamHubRuntime();
    let failMeetings = true;
    runtime.server.on("GET", "/v0/tenants/{tenantId}/memory", ({ query }) => {
      if (failMeetings) {
        return teamHubErrorResponse(503, "UNAVAILABLE", "Meetings unavailable");
      }
      return {
        items:
          query.get("kind") === "meeting"
            ? [
                meeting(
                  "meeting-launch",
                  "Meetings/2026/11/12/Meeting 15-30-00",
                ),
              ]
            : [],
      };
    });
    const scrollIntoView = vi.fn();
    defineGlobalProperty(HTMLElement.prototype, "scrollIntoView", {
      value: scrollIntoView,
      writable: true,
    });
    const router = createMemoryRouter(
      [
        { element: <p>Previous page</p>, path: "/t/:tenantId/apps" },
        { element: <JumpPage />, path: "/t/:tenantId/jump" },
      ],
      {
        initialEntries: [
          "/t/tenant-northstar/apps",
          "/t/tenant-northstar/jump",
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

    const list = await screen.findByRole("listbox", { name: "Places" });
    expect(
      within(list).getByRole("option", { name: /Another Me/ }),
    ).toBeVisible();
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Meetings could not be loaded.",
    );

    failMeetings = false;
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(
      await within(list).findByRole("option", { name: /Nov 12, 15:30/ }),
    ).toBeVisible();

    const field = screen.getByRole("combobox", {
      name: "Where do you want to go?",
    });
    fireEvent.keyDown(field, { key: "ArrowDown" });
    expect(scrollIntoView).toHaveBeenCalledWith({ block: "nearest" });

    fireEvent.keyDown(field, { key: "Escape" });
    expect(await screen.findByText("Previous page")).toBeVisible();

    await router.navigate("/t/tenant-northstar/jump");
    fireEvent.click(await screen.findByRole("button", { name: "Back" }));
    expect(await screen.findByText("Previous page")).toBeVisible();
  });

  it("ignores Enter and Escape while an IME composition is active", async () => {
    const router = renderJump();
    const field = await screen.findByRole("combobox", {
      name: "Where do you want to go?",
    });
    await screen.findByRole("listbox", { name: "Places" });

    fireEvent.change(field, { target: { value: "another" } });
    fireEvent.keyDown(field, { key: "Enter", isComposing: true });
    fireEvent.keyDown(field, {
      key: "Enter",
      isComposing: false,
      keyCode: 229,
    });
    fireEvent.keyDown(field, { key: "Escape", isComposing: true });
    fireEvent.keyDown(field, {
      key: "Escape",
      isComposing: false,
      keyCode: 229,
    });

    expect(router.state.location.pathname).toBe("/t/tenant-northstar/jump");
    expect(screen.queryByText("Opened the room")).toBeNull();
    expect(screen.queryByText("Workspace rooms")).toBeNull();
  });

  it("falls back to tenant rooms on Escape or Back when opened directly without in-app history", async () => {
    const router = renderJump({ historyIdx: 0 });
    const field = await screen.findByRole("combobox", {
      name: "Where do you want to go?",
    });

    fireEvent.keyDown(field, { key: "Escape" });
    expect(await screen.findByText("Workspace rooms")).toBeVisible();
    expect(router.state.location.pathname).toBe("/t/tenant-northstar/rooms");

    const secondRouter = renderJump({ historyIdx: 0 });
    const backButtons = await screen.findAllByRole("button", { name: "Back" });
    fireEvent.click(backButtons.at(-1)!);
    expect(secondRouter.state.location.pathname).toBe(
      "/t/tenant-northstar/rooms",
    );
  });

  it("truncates long unspaced titles inside bounded flex rows so the detail label stays inside 390px viewports (#1195)", async () => {
    const longUnspacedTitle =
      "ChaosRoom_https://example.com/extremely/long/unbroken/path/segment/that/would/overflow/mobile/viewport/390x844";
    const runtime = createTestTeamHubRuntime();
    const owner = runtime.seed.identity.actors[0]!;
    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/rooms", () => ({
        items: [
          {
            created_at: "2026-12-01T00:00:00Z",
            created_by: owner,
            id: "room-long-unspaced",
            kind: "room",
            latest_room_seq: 1,
            name: longUnspacedTitle,
            read_through_room_seq: 1,
            tenant_id: runtime.seed.tenant.id,
            unread_mention_count: 0,
            unread_message_count: 0,
            updated_at: "2026-12-12T10:00:00Z",
          },
        ],
        page: { has_more: false },
      }))
      .on("GET", "/v0/tenants/{tenantId}/memory", () => ({ items: [] }));

    const router = createMemoryRouter(
      [{ element: <JumpPage />, path: "/t/:tenantId/jump" }],
      { initialEntries: ["/t/tenant-northstar/jump"] },
    );
    render(
      <QueryClientProvider client={new QueryClient()}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <RouterProvider router={router} />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const list = await screen.findByRole("listbox", { name: "Places" });
    expect(list).toHaveClass("min-w-0");

    const titleSpan = await within(list).findByText(longUnspacedTitle);
    const link = titleSpan.closest("a")!;
    const option = link.closest("li")!;
    const detailSpan = within(link).getByText("Room");

    expect(option).toHaveClass("min-w-0");
    expect(link).toHaveClass("min-w-0", "overflow-hidden");
    expect(titleSpan).toHaveClass("min-w-0", "flex-1", "truncate");
    expect(titleSpan).toHaveAttribute("title", longUnspacedTitle);
    expect(detailSpan).toHaveClass("shrink-0");
  });

  it("resets query and activeIndex when tenantId changes and renders on bg-app-canvas", async () => {
    const runtime = createTestTeamHubRuntime();
    const owner = runtime.seed.identity.actors[0]!;
    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/rooms", ({ params }) => ({
        items: [
          {
            created_at: "2026-12-01T00:00:00Z",
            created_by: owner,
            id: `room-alpha-${params.tenantId}`,
            kind: "room",
            latest_room_seq: 1,
            name:
              params.tenantId === "tenant-southstar"
                ? "Southstar Ops"
                : "Northstar Ops",
            read_through_room_seq: 1,
            tenant_id: params.tenantId ?? "tenant-northstar",
            unread_mention_count: 0,
            unread_message_count: 0,
            updated_at: "2026-12-12T10:00:00Z",
          },
          {
            created_at: "2026-12-01T00:00:00Z",
            created_by: owner,
            id: `room-beta-${params.tenantId}`,
            kind: "room",
            latest_room_seq: 1,
            name:
              params.tenantId === "tenant-southstar"
                ? "Southstar Design"
                : "Northstar Design",
            read_through_room_seq: 1,
            tenant_id: params.tenantId ?? "tenant-northstar",
            unread_mention_count: 0,
            unread_message_count: 0,
            updated_at: "2026-12-12T09:00:00Z",
          },
        ],
        page: { has_more: false },
      }))
      .on("GET", "/v0/tenants/{tenantId}/memory", () => ({ items: [] }));

    const router = createMemoryRouter(
      [{ element: <JumpPage />, path: "/t/:tenantId/jump" }],
      { initialEntries: ["/t/tenant-northstar/jump"] },
    );
    render(
      <QueryClientProvider client={new QueryClient()}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <RouterProvider router={router} />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(screen.getByRole("main")).toHaveClass("bg-app-canvas");
    expect(screen.getByRole("main")).not.toHaveClass("bg-app-surface");

    const fieldA = await screen.findByRole("combobox", {
      name: "Where do you want to go?",
    });
    const listA = await screen.findByRole("listbox", { name: "Places" });
    await within(listA).findByRole("option", { name: /Northstar Ops/ });

    // Enter a query and move activeIndex past 0 under Tenant A.
    fireEvent.change(fieldA, { target: { value: "Northstar" } });
    expect(fieldA).toHaveValue("Northstar");
    fireEvent.keyDown(fieldA, { key: "ArrowDown" });
    const optionsA = within(listA).getAllByRole("option");
    expect(optionsA[1]).toHaveAttribute("aria-selected", "true");

    // Switching to Tenant B must reset query to "" and activeIndex to 0.
    await act(async () => {
      await router.navigate("/t/tenant-southstar/jump");
    });
    const fieldB = await screen.findByRole("combobox", {
      name: "Where do you want to go?",
    });
    expect(fieldB).toHaveValue("");
    const listB = await screen.findByRole("listbox", { name: "Places" });
    await within(listB).findByRole("option", { name: /Southstar Ops/ });
    const optionsB = within(listB).getAllByRole("option");
    expect(optionsB[0]).toHaveAttribute("aria-selected", "true");
    expect(optionsB[1]).toHaveAttribute("aria-selected", "false");
  });

  it("filters Engineering-only destinations out of /jump in Everyday Mode (S1-06)", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/tenants/{tenantId}/memory", () => ({
      items: [],
    }));
    const router = createMemoryRouter(
      [{ element: <JumpPage />, path: "/t/:tenantId/jump" }],
      { initialEntries: ["/t/tenant-northstar/jump"] },
    );
    render(
      <QueryClientProvider
        client={
          new QueryClient({ defaultOptions: { queries: { retry: false } } })
        }
      >
        <TeamHubRuntimeProvider runtime={runtime}>
          <InterfaceContext
            value={
              { simple: true } as Parameters<
                typeof InterfaceContext.Provider
              >[0]["value"]
            }
          >
            <RouterProvider router={router} />
          </InterfaceContext>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const list = await screen.findByRole("listbox", { name: "Places" });
    expect(within(list).getByRole("option", { name: /Library/ })).toBeVisible();
    expect(
      within(list).getByRole("option", { name: /Automations/ }),
    ).toBeVisible();
    expect(
      within(list).getByRole("option", { name: /^Settings/ }),
    ).toBeVisible();
    expect(within(list).getByRole("option", { name: /Models/ })).toBeVisible();

    for (const engineeringOnly of [
      /Connectors/,
      /Computers/,
      /Data & Migration/,
      /Resources & Processes/,
      /Local Mirror & Recovery/,
      /Moments/,
      /Ideas/,
      /Goals/,
      /ADRs/,
      /Runbooks/,
    ]) {
      expect(
        within(list).queryByRole("option", { name: engineeringOnly }),
      ).toBeNull();
    }

    const field = screen.getByRole("combobox", {
      name: "Where do you want to go?",
    });
    for (const query of ["pulse", "moments"]) {
      fireEvent.change(field, { target: { value: query } });
      expect(await screen.findByRole("status")).toHaveTextContent(
        "Nothing matches that.",
      );
    }
  });

  it("preserves Personal Pulse (moments) for pulse/moments searches in Engineering Mode /jump (#2927)", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/tenants/{tenantId}/memory", () => ({
      items: [],
    }));
    const router = createMemoryRouter(
      [{ element: <JumpPage />, path: "/t/:tenantId/jump" }],
      { initialEntries: ["/t/tenant-northstar/jump"] },
    );
    render(
      <QueryClientProvider
        client={
          new QueryClient({ defaultOptions: { queries: { retry: false } } })
        }
      >
        <TeamHubRuntimeProvider runtime={runtime}>
          <InterfaceContext
            value={
              { simple: false } as Parameters<
                typeof InterfaceContext.Provider
              >[0]["value"]
            }
          >
            <RouterProvider router={router} />
          </InterfaceContext>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const field = await screen.findByRole("combobox", {
      name: "Where do you want to go?",
    });
    for (const query of ["pulse", "moments"]) {
      fireEvent.change(field, { target: { value: query } });
      const list = await screen.findByRole("listbox", { name: "Places" });
      expect(
        within(list).getByRole("option", { name: /^Moments/ }),
      ).toBeVisible();
    }
  });
});
