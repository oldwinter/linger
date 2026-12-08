import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import { createMemoryRouter } from "react-router";
import { RouterProvider } from "react-router/dom";
import { expect, it } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";

import { HandOffPage } from "./hand-off-page";
import { roomMembersQueryKey } from "./room-queries";

it("hands a named job to someone else in the room", async () => {
  const runtime = createTestTeamHubRuntime();
  const posts: unknown[] = [];
  runtime.server.on(
    "POST",
    "/v0/tenants/{tenantId}/work-items",
    ({ body, request }) => {
      posts.push({
        body,
        idempotencyKey: request.headers.get("Idempotency-Key"),
      });
      return Response.json({ id: "work-item-handed" }, { status: 201 });
    },
  );
  renderPage(runtime, "/t/tenant-northstar/rooms/room-gtm-launch/hand-off");

  const agent = await screen.findByRole("button", {
    name: "Hand it to Lev8 GTM",
  });
  expect(screen.queryByRole("main")).toBeNull();
  const person = screen.getByRole("button", { name: "Hand it to Maya Chen" });
  expect(
    screen.queryByRole("button", { name: "Hand it to Jenny Bin" }),
  ).not.toBeInTheDocument();
  expect(agent.compareDocumentPosition(person)).toBe(
    Node.DOCUMENT_POSITION_FOLLOWING,
  );
  expect(agent).toBeDisabled();

  fireEvent.change(screen.getByLabelText("What needs doing"), {
    target: { value: "Ship the launch note" },
  });
  expect(agent).toBeEnabled();
  fireEvent.click(agent);

  expect(
    await screen.findByText("Lev8 GTM has it. It waits on the dashboard."),
  ).toBeVisible();
  expect(
    screen.getByRole("link", { name: "See it on the dashboard" }),
  ).toHaveAttribute("href", "/t/tenant-northstar/dashboard/work-item-handed");
  expect(posts).toEqual([
    {
      body: {
        assignee_actor_ids: ["actor-lev8"],
        description: "",
        kind: "issue",
        origin_room_id: "room-gtm-launch",
        priority: "medium",
        title: "Ship the launch note",
      },
      idempotencyKey: expect.any(String),
    },
  ]);
});

it("keeps a thread with its room", async () => {
  const runtime = createTestTeamHubRuntime();
  const parent = runtime.seed.rooms.find((room) => room.id === "room-all");
  runtime.seed.rooms.push({
    ...parent!,
    id: "room-thread",
    kind: "thread",
    name: "A side thread",
    parent_room_id: "room-all",
  });
  renderPage(runtime, "/t/tenant-northstar/rooms/room-thread/hand-off");

  expect(
    await screen.findByText(
      "A thread stays with its room. Hand work off from the room itself.",
    ),
  ).toBeVisible();
  expect(
    screen.queryByRole("button", { name: /Hand it to/ }),
  ).not.toBeInTheDocument();
});

it("matches the current actor by tenant and focuses the title field once loaded", async () => {
  const runtime = createTestTeamHubRuntime();
  runtime.server.on("GET", "/v0/me", () => ({
    ...runtime.seed.identity,
    actors: [
      {
        display_name: "Other Tenant Jenny",
        id: "actor-other-tenant",
        kind: "human",
        tenant_id: "tenant-other",
      },
      ...runtime.seed.identity.actors,
    ],
  }));
  renderPage(runtime, "/t/tenant-northstar/rooms/room-gtm-launch/hand-off");

  const field = await screen.findByLabelText("What needs doing");
  expect(field).toHaveFocus();
  expect(
    screen.queryByRole("button", { name: "Hand it to Jenny Bin" }),
  ).not.toBeInTheDocument();
  expect(
    screen.getByRole("button", { name: "Hand it to Maya Chen" }),
  ).toBeVisible();
});

it("shows a retryable alert instead of an empty candidate state when members fail to load", async () => {
  const runtime = createTestTeamHubRuntime();
  let failed = true;
  runtime.server.on("GET", "/v0/rooms/{roomId}/members", () => {
    if (failed) {
      return teamHubErrorResponse(503, "UNAVAILABLE", "Members unavailable");
    }
    return {
      items: runtime.seed.membersByRoom.get("room-gtm-launch") ?? [],
      page: { has_more: false },
    };
  });
  renderPage(runtime, "/t/tenant-northstar/rooms/room-gtm-launch/hand-off");

  expect(await screen.findByRole("alert")).toHaveTextContent(
    "This room could not be opened.",
  );
  expect(
    screen.queryByText("There is no one else here to hand work to."),
  ).toBeNull();

  failed = false;
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  expect(
    await screen.findByRole("button", { name: "Hand it to Maya Chen" }),
  ).toBeVisible();
});

it("handles null actors/members slices safely, wraps input in ui-field-frame, and constrains long candidate names (#668, #669)", async () => {
  const runtime = createTestTeamHubRuntime();
  const longName = "SuperLongUnspacedAutonomousCodeReviewerAgentV20261208";
  runtime.server.on("GET", "/v0/me", () => ({
    ...runtime.seed.identity,
    actors: null as never,
  }));

  const nilMembersClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  nilMembersClient.setQueryData(
    roomMembersQueryKey("tenant-northstar", "room-gtm-launch"),
    {
      items: null,
      page: { has_more: false },
    },
  );
  // Prevent refetch from overwriting the injected Go nil-slice cache entry.
  runtime.server.on("GET", "/v0/rooms/{roomId}/members", () => ({
    items: [],
    page: { has_more: false },
  }));

  const { unmount } = render(
    <QueryClientProvider client={nilMembersClient}>
      <TeamHubRuntimeProvider runtime={runtime}>
        <RouterProvider
          router={createMemoryRouter(
            [
              {
                element: <HandOffPage />,
                path: "/t/:tenantId/rooms/:roomId/hand-off",
              },
            ],
            {
              initialEntries: [
                "/t/tenant-northstar/rooms/room-gtm-launch/hand-off",
              ],
            },
          )}
        />
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );

  expect(
    await screen.findByText("There is no one else here to hand work to."),
  ).toBeVisible();
  const input = screen.getByLabelText("What needs doing");
  expect(input.closest(".ui-field-frame")).not.toBeNull();
  unmount();

  const seedMember = runtime.seed.membersByRoom.get("room-gtm-launch")![0]!;
  runtime.server.on("GET", "/v0/rooms/{roomId}/members", () => ({
    items: [
      {
        ...seedMember,
        actor: {
          ...seedMember.actor,
          display_name: longName,
          id: "actor-long",
          kind: "agent" as const,
          tenant_id: "tenant-northstar",
        },
      },
    ],
    page: { has_more: false },
  }));
  renderPage(runtime, "/t/tenant-northstar/rooms/room-gtm-launch/hand-off");

  const longBtn = await screen.findByRole("button", {
    name: `Hand it to ${longName}`,
  });
  expect(longBtn.className).toContain("max-w-full");
  expect(longBtn.querySelector(".truncate")).not.toBeNull();
});

function renderPage(
  runtime: ReturnType<typeof createTestTeamHubRuntime>,
  initialEntry: string,
) {
  const router = createMemoryRouter(
    [
      {
        element: <HandOffPage />,
        path: "/t/:tenantId/rooms/:roomId/hand-off",
      },
    ],
    { initialEntries: [initialEntry] },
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
}
