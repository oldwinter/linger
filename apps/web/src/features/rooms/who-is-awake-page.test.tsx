import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { describe, expect, it } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";

import { tenantAgentAvailabilityQueryKey } from "./room-queries";
import { WhoIsAwakePage } from "./who-is-awake-page";

function availability(
  actorId: string,
  status: "online" | "offline",
  label: string,
) {
  return {
    actor_id: actorId,
    availability: { active_task_count: 0, label, status },
  };
}

describe("Who is awake", () => {
  it("puts the awake agent first and opens their chat", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/agent-availability",
      () => ({
        items: [
          availability("actor-lev8", "offline", "Offline"),
          availability("actor-codex", "online", "Online"),
          availability("actor-delegate", "offline", "Offline"),
        ],
        page: { has_more: false },
      }),
    );
    const router = createMemoryRouter(
      [
        { element: <WhoIsAwakePage />, path: "/t/:tenantId/awake" },
        {
          element: <p>Opened the chat</p>,
          path: "/t/:tenantId/rooms/:roomId/chat",
        },
      ],
      { initialEntries: ["/t/tenant-northstar/awake"] },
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

    expect(await screen.findByText("1 is awake.")).toBeVisible();
    const names = screen
      .getAllByRole("listitem")
      .map((item) => item.textContent);
    expect(names[0]).toContain("Codex");
    expect(names[0]).toContain("Online");
    expect(screen.getByRole("link", { name: "Talk to Codex" })).toHaveAttribute(
      "href",
      "/t/tenant-northstar/rooms/room-dm-codex/chat",
    );
    expect(screen.getByText("Lev8 GTM")).toBeVisible();
    expect(screen.getAllByText("Offline").length).toBeGreaterThan(0);
    expect(screen.getByRole("link", { name: "Back to chats" })).toHaveAttribute(
      "href",
      "/t/tenant-northstar/rooms",
    );
  });

  it("offers Retry when loading availability fails", async () => {
    const runtime = createTestTeamHubRuntime();
    let fail = true;
    runtime.server.on("GET", "/v0/tenants/{tenantId}/agent-availability", () =>
      fail
        ? teamHubErrorResponse(503, "UNAVAILABLE", "Unavailable")
        : {
            items: [availability("actor-codex", "online", "Online")],
            page: { has_more: false },
          },
    );
    const router = createMemoryRouter(
      [{ element: <WhoIsAwakePage />, path: "/t/:tenantId/awake" }],
      { initialEntries: ["/t/tenant-northstar/awake"] },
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

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Who is awake could not be loaded.",
    );
    fail = false;
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText("1 is awake.")).toBeVisible();
  });

  it("handles null items slices and stacks long unspaced agent names cleanly for 390px viewports (#669)", async () => {
    const runtime = createTestTeamHubRuntime();
    const longName = "SuperLongUnspacedAutonomousCodeReviewerAgentV20261208";
    const baseAgent = runtime.seed.tenantAgents[0]!;
    runtime.server.on("GET", "/v0/tenants/{tenantId}/agents", () => ({
      items: [
        {
          ...baseAgent,
          actor: {
            ...baseAgent.actor,
            display_name: longName,
            id: "actor-long-awake",
          },
        },
      ],
      page: { has_more: false },
    }));
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/agent-availability",
      () => ({
        items: [availability("actor-long-awake", "online", "Online · Idle")],
        page: { has_more: false },
      }),
    );
    runtime.server.on("GET", "/v0/tenants/{tenantId}/rooms", () => ({
      items: [
        {
          ...runtime.seed.rooms[0]!,
          archived_at: undefined,
          direct_peer: {
            display_name: longName,
            id: "actor-long-awake",
            kind: "agent" as const,
            tenant_id: "tenant-northstar",
          },
          id: "room-dm-long",
          participation: "joined" as const,
        },
      ],
      page: { has_more: false },
    }));
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    // Exercise the component's own null-items guard even before refetch completes.
    queryClient.setQueryData(
      tenantAgentAvailabilityQueryKey("tenant-northstar"),
      { items: null, page: { has_more: false } },
    );
    const router = createMemoryRouter(
      [{ element: <WhoIsAwakePage />, path: "/t/:tenantId/awake" }],
      { initialEntries: ["/t/tenant-northstar/awake"] },
    );
    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <RouterProvider router={router} />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const talkLink = await screen.findByRole("link", {
      name: `Talk to ${longName}`,
    });
    expect(talkLink.className).toContain("max-w-full");
    expect(talkLink.className).toContain("min-h-11");
    expect(talkLink.querySelector(".truncate")).not.toBeNull();
    const row = talkLink.closest("li");
    expect(row?.className).toContain("flex-col");
    expect(row?.className).toContain("sm:flex-row");
  });

  it("localizes Online and Offline availability labels in zh-CN", async () => {
    await setLanguage("zh-CN");
    try {
      const runtime = createTestTeamHubRuntime();
      runtime.server.on(
        "GET",
        "/v0/tenants/{tenantId}/agent-availability",
        () => ({
          items: [
            availability("actor-codex", "online", "Online"),
            availability("actor-lev8", "offline", "Offline"),
          ],
          page: { has_more: false },
        }),
      );
      const router = createMemoryRouter(
        [{ element: <WhoIsAwakePage />, path: "/t/:tenantId/awake" }],
        { initialEntries: ["/t/tenant-northstar/awake"] },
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

      expect(await screen.findByText(zhCN.agentInfo.online)).toBeVisible();
      expect(screen.getByText(zhCN.agentAvailability.offline)).toBeVisible();
      expect(screen.queryByText("Online")).not.toBeInTheDocument();
      expect(screen.queryByText("Offline")).not.toBeInTheDocument();
    } finally {
      resetLanguageForTest();
    }
  });

  it("filters awake agents and renders Orbital Dial and Split-Flap styles", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/agent-availability",
      () => ({
        items: [
          availability("actor-codex", "online", "Online"),
          availability("actor-lev8", "offline", "Offline"),
        ],
        page: { has_more: false },
      }),
    );
    const router = createMemoryRouter(
      [{ element: <WhoIsAwakePage />, path: "/t/:tenantId/awake" }],
      { initialEntries: ["/t/tenant-northstar/awake"] },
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

    expect(await screen.findByText("1 is awake.")).toBeVisible();
    fireEvent.click(screen.getByRole("tab", { name: /Online only/ }));
    expect(screen.getAllByRole("listitem")).toHaveLength(1);
    expect(screen.getByText("Codex")).toBeVisible();

    fireEvent.click(screen.getByRole("radio", { name: "Orbital Dial" }));
    expect(
      document.querySelector('[data-deck-visual="orbital-dial"]'),
    ).not.toBeNull();

    fireEvent.click(screen.getByRole("radio", { name: "Split-Flap" }));
    expect(
      document.querySelector('[data-deck-visual="split-flap"]'),
    ).not.toBeNull();
  });

  it("renders cleanly when agent.actor.display_name and optional fields are Go JSON null (#999)", async () => {
    const runtime = createTestTeamHubRuntime();
    const baseAgent = runtime.seed.tenantAgents[0]!;
    runtime.server.on("GET", "/v0/tenants/{tenantId}/agents", () => ({
      items: [
        {
          ...baseAgent,
          actor: {
            ...baseAgent.actor,
            display_name: null as unknown as string,
            id: "actor-null-name",
          },
          avatar_key: null as unknown as string,
          description: null as unknown as string,
          runtime: { model: null as unknown as string },
        },
        baseAgent,
      ],
      page: { has_more: false },
    }));
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/agent-availability",
      () => ({
        items: [
          availability("actor-null-name", "online", "Online"),
          availability(baseAgent.actor.id, "offline", "Offline"),
        ],
        page: { has_more: false },
      }),
    );

    const router = createMemoryRouter(
      [{ element: <WhoIsAwakePage />, path: "/t/:tenantId/awake" }],
      { initialEntries: ["/t/tenant-northstar/awake"] },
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

    expect(await screen.findByText("1 is awake.")).toBeVisible();
    expect(screen.getByText("Unknown member")).toBeVisible();
  });
});
