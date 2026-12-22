import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { describe, expect, it } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import zhDiagnosticShard from "@/i18n/locales/lingerx/runtime-diagnostics-lingerx.zh-CN.json";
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

  it("localizes Antigravity empty-catalog diagnostics across All and Local tabs in zh-CN and clears cleanly on recovery", async () => {
    await setLanguage("zh-CN");
    const zhDiag = zhDiagnosticShard.runtimeDiagnosticsLingerx;
    const expectedCopy = zhDiag.emptyCatalogWithApp.replace(
      "{app}",
      "Antigravity",
    );
    try {
      const runtime = createTestTeamHubRuntime();
      const baseAgent = runtime.seed.tenantAgents[0]!;
      const agyAgent = {
        ...baseAgent,
        actor: {
          ...baseAgent.actor,
          display_name: "Antigravity Assistant",
          id: "actor-antigravity",
        },
        description: "Local Antigravity assistant description",
        runtime: {
          model: "google/gemini-3-pro",
          placement: {
            computer_id: "computer-demo-mac",
            runtime_type: "antigravity" as const,
            type: "local" as const,
            workspace_grant_id: "grant-demo",
          },
        },
      };
      runtime.server.on("GET", "/v0/tenants/{tenantId}/agents", () => ({
        items: [agyAgent, runtime.seed.tenantAgents[1]!],
        page: { has_more: false },
      }));

      let recovered = false;
      const buildAvailability = () => ({
        items: [
          recovered
            ? {
                actor_id: "actor-antigravity",
                availability: {
                  active_task_count: 0,
                  label: "Online",
                  reason: "online" as const,
                  status: "online" as const,
                },
                local_runtime_status: {
                  computer_id: "computer-demo-mac",
                  computer_status: "online" as const,
                  connection_status: "connected" as const,
                  display_name: "Demo MacBook",
                  runtime_type: "antigravity" as const,
                  status: "ready" as const,
                },
              }
            : {
                actor_id: "actor-antigravity",
                availability: {
                  active_task_count: 0,
                  current_activity: {
                    summary: "Antigravity returned no selectable models",
                  },
                  label: "Needs attention",
                  reason: "runtime_error" as const,
                  status: "error" as const,
                },
                local_runtime_status: {
                  computer_id: "computer-demo-mac",
                  computer_status: "online" as const,
                  connection_status: "connected" as const,
                  display_name: "Demo MacBook",
                  error_code: "RUNTIME_DIAGNOSTIC_FAILED" as const,
                  message: "Antigravity returned no selectable models",
                  runtime_type: "antigravity" as const,
                  status: "error" as const,
                },
              },
          availability(
            runtime.seed.tenantAgents[1]!.actor.id,
            "online",
            "Online",
          ),
        ],
        page: { has_more: false },
      });

      runtime.server.on(
        "GET",
        "/v0/tenants/{tenantId}/agent-availability",
        buildAvailability,
      );

      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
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

      // Default "All" tab shows Chinese badge + localized summary and accessible note.
      const note = await screen.findByRole("note", { name: expectedCopy });
      expect(note).toBeVisible();
      expect(note).toHaveTextContent(expectedCopy);
      expect(note).toHaveAttribute("title", expectedCopy);
      expect(note).not.toHaveClass("line-clamp-2");
      expect(
        screen.getByText(zhCN.agentAvailability.needsAttention),
      ).toBeVisible();
      expect(
        screen.queryByText("Antigravity returned no selectable models"),
      ).not.toBeInTheDocument();

      // Switch to "Local computer" tab: same localized summary and details disclosure.
      fireEvent.click(
        screen.getByRole("tab", {
          name: new RegExp(zhCN.roomDeck.awakeFilterLocal),
        }),
      );
      const localNote = screen.getByRole("note", { name: expectedCopy });
      expect(localNote).toBeVisible();
      expect(localNote).not.toHaveClass("line-clamp-2");
      expect(
        screen.queryByText("Antigravity returned no selectable models"),
      ).not.toBeInTheDocument();

      const toggle = screen.getByRole("button", {
        name: zhDiag.showDiagnosticDetailsAria,
      });
      expect(toggle).toHaveAttribute("aria-expanded", "false");
      expect(toggle).not.toHaveAttribute("aria-controls");

      toggle.focus();
      fireEvent.click(toggle);
      expect(document.activeElement).toBe(toggle);
      expect(toggle).toHaveAttribute("aria-expanded", "true");
      const controlsId = toggle.getAttribute("aria-controls");
      expect(controlsId).toBeTruthy();
      expect(document.getElementById(controlsId!)).toBe(
        screen.getByTestId("runtime-diagnostic-details-panel"),
      );
      expect(screen.getByText(zhDiag.diagnosticDetailsHeading)).toBeVisible();
      expect(
        screen.getByText("Antigravity returned no selectable models"),
      ).toBeVisible();

      // Recovering to online removes diagnostic note, badge, and expanded details cleanly.
      recovered = true;
      await act(async () => {
        await queryClient.refetchQueries({
          queryKey: tenantAgentAvailabilityQueryKey("tenant-northstar"),
        });
      });

      await waitFor(() =>
        expect(screen.queryByRole("note")).not.toBeInTheDocument(),
      );
      expect(screen.queryByText(expectedCopy)).not.toBeInTheDocument();
      expect(
        screen.queryByText("Antigravity returned no selectable models"),
      ).not.toBeInTheDocument();
      const restoredDescription = screen.getByText(
        "Local Antigravity assistant description",
      );
      expect(restoredDescription).toBeVisible();
      expect(restoredDescription).toHaveClass("line-clamp-2");
    } finally {
      resetLanguageForTest();
    }
  });

  it("resets expanded diagnostic state after recovery recurrence and tab filtering without auto-reopening", async () => {
    await setLanguage("zh-CN");
    const zhDiag = zhDiagnosticShard.runtimeDiagnosticsLingerx;
    try {
      const runtime = createTestTeamHubRuntime();
      const baseAgent = runtime.seed.tenantAgents[0]!;
      const agentA = {
        ...baseAgent,
        actor: {
          ...baseAgent.actor,
          display_name: "Antigravity Alpha",
          id: "actor-agy-alpha",
        },
        description: "Alpha description",
        runtime: {
          model: "google/gemini-3-pro",
          placement: {
            computer_id: "computer-demo-mac",
            runtime_type: "antigravity" as const,
            type: "local" as const,
            workspace_grant_id: "grant-demo",
          },
        },
      };
      const agentB = {
        ...baseAgent,
        actor: {
          ...baseAgent.actor,
          display_name: "Antigravity Beta",
          id: "actor-agy-beta",
        },
        description: "Beta description",
        runtime: {
          model: "google/gemini-3-flash",
          placement: {
            computer_id: "computer-demo-mac",
            runtime_type: "antigravity" as const,
            type: "local" as const,
            workspace_grant_id: "grant-demo",
          },
        },
      };
      const onlineAgent = runtime.seed.tenantAgents[1]!;

      runtime.server.on("GET", "/v0/tenants/{tenantId}/agents", () => ({
        items: [agentA, agentB, onlineAgent],
        page: { has_more: false },
      }));

      let alphaRecovered = false;
      const errorItem = (actorId: string) => ({
        actor_id: actorId,
        availability: {
          active_task_count: 0,
          current_activity: {
            summary: "Antigravity returned no selectable models",
          },
          label: "Needs attention",
          reason: "runtime_error" as const,
          status: "error" as const,
        },
        local_runtime_status: {
          computer_id: "computer-demo-mac",
          computer_status: "online" as const,
          connection_status: "connected" as const,
          display_name: "Demo MacBook",
          error_code: "RUNTIME_DIAGNOSTIC_FAILED" as const,
          message: "Antigravity returned no selectable models",
          runtime_type: "antigravity" as const,
          status: "error" as const,
        },
      });
      const readyItem = (actorId: string) => ({
        actor_id: actorId,
        availability: {
          active_task_count: 0,
          label: "Online",
          reason: "online" as const,
          status: "online" as const,
        },
        local_runtime_status: {
          computer_id: "computer-demo-mac",
          computer_status: "online" as const,
          connection_status: "connected" as const,
          display_name: "Demo MacBook",
          runtime_type: "antigravity" as const,
          status: "ready" as const,
        },
      });

      runtime.server.on(
        "GET",
        "/v0/tenants/{tenantId}/agent-availability",
        () => ({
          items: [
            alphaRecovered
              ? readyItem("actor-agy-alpha")
              : errorItem("actor-agy-alpha"),
            errorItem("actor-agy-beta"),
            availability(onlineAgent.actor.id, "online", "Online"),
          ],
          page: { has_more: false },
        }),
      );

      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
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

      // Repeat expand -> recover -> recur across 3 cycles: Alpha and Beta must stay collapsed.
      for (let cycle = 0; cycle < 3; cycle += 1) {
        const toggles = await screen.findAllByTestId(
          "runtime-diagnostic-details-toggle",
        );
        expect(toggles).toHaveLength(2);
        for (const button of toggles) {
          expect(button).toHaveAttribute("aria-expanded", "false");
          expect(button).not.toHaveAttribute("aria-controls");
        }
        fireEvent.click(toggles[0]!);
        expect(toggles[0]!).toHaveAttribute("aria-expanded", "true");
        expect(
          screen.getByText("Antigravity returned no selectable models"),
        ).toBeVisible();

        alphaRecovered = true;
        await act(async () => {
          await queryClient.refetchQueries({
            queryKey: tenantAgentAvailabilityQueryKey("tenant-northstar"),
          });
        });
        await waitFor(() =>
          expect(
            screen.getAllByTestId("runtime-diagnostic-details-toggle"),
          ).toHaveLength(1),
        );
        expect(
          screen.queryByText("Antigravity returned no selectable models"),
        ).not.toBeInTheDocument();

        alphaRecovered = false;
        await act(async () => {
          await queryClient.refetchQueries({
            queryKey: tenantAgentAvailabilityQueryKey("tenant-northstar"),
          });
        });
        await waitFor(() =>
          expect(
            screen.getAllByTestId("runtime-diagnostic-details-toggle"),
          ).toHaveLength(2),
        );
        for (const button of screen.getAllByTestId(
          "runtime-diagnostic-details-toggle",
        )) {
          expect(button).toHaveAttribute("aria-expanded", "false");
          expect(button).not.toHaveAttribute("aria-controls");
        }
        expect(
          screen.queryByText("Antigravity returned no selectable models"),
        ).not.toBeInTheDocument();
      }

      // Expand Alpha, switch to "Online only" tab, then back to "All": starts collapsed.
      const togglesBeforeTabSwitch = screen.getAllByTestId(
        "runtime-diagnostic-details-toggle",
      );
      fireEvent.click(togglesBeforeTabSwitch[0]!);
      expect(
        screen.getByRole("button", { name: zhDiag.hideDiagnosticDetailsAria }),
      ).toHaveAttribute("aria-expanded", "true");

      fireEvent.click(
        screen.getByRole("tab", {
          name: new RegExp(zhCN.roomDeck.awakeFilterOnline),
        }),
      );
      expect(
        screen.queryByTestId("runtime-diagnostic-details-toggle"),
      ).not.toBeInTheDocument();

      fireEvent.click(
        screen.getByRole("tab", {
          name: new RegExp(zhCN.roomDeck.awakeFilterAll),
        }),
      );
      for (const button of screen.getAllByTestId(
        "runtime-diagnostic-details-toggle",
      )) {
        expect(button).toHaveAttribute("aria-expanded", "false");
        expect(button).not.toHaveAttribute("aria-controls");
      }
      expect(
        screen.queryByText("Antigravity returned no selectable models"),
      ).not.toBeInTheDocument();
    } finally {
      resetLanguageForTest();
    }
  });

  it("renders consistent localized English empty-catalog guidance without line-clamp truncation and optional detail disclosure", async () => {
    const expectedCopy =
      "Antigravity hasn't returned any available models yet. Try again shortly or check model settings.";
    const runtime = createTestTeamHubRuntime();
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/agent-availability",
      () => ({
        items: [
          {
            actor_id: "actor-codex",
            availability: {
              active_task_count: 0,
              current_activity: {
                summary: "Antigravity returned no selectable models",
              },
              label: "Needs attention",
              reason: "runtime_error" as const,
              status: "error" as const,
            },
            local_runtime_status: {
              computer_id: "computer-demo-mac",
              computer_status: "online" as const,
              connection_status: "connected" as const,
              display_name: "Demo MacBook",
              error_code: "RUNTIME_DIAGNOSTIC_FAILED" as const,
              message: "Antigravity returned no selectable models",
              runtime_type: "antigravity" as const,
              status: "error" as const,
            },
          },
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

    const note = await screen.findByRole("note", { name: expectedCopy });
    expect(note).toBeVisible();
    expect(note).toHaveAttribute("title", expectedCopy);
    expect(note).not.toHaveClass("line-clamp-2");
    expect(
      screen.queryByText("Antigravity returned no selectable models"),
    ).not.toBeInTheDocument();

    const toggle = screen.getByRole("button", {
      name: "Show original diagnostic details",
    });
    expect(toggle).not.toHaveAttribute("aria-controls");
    fireEvent.click(toggle);
    const controlsId = toggle.getAttribute("aria-controls");
    expect(controlsId).toBeTruthy();
    expect(document.getElementById(controlsId!)).toBe(
      screen.getByTestId("runtime-diagnostic-details-panel"),
    );
    expect(
      screen.getByText("Antigravity returned no selectable models"),
    ).toBeVisible();
  });
});
