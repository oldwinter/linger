// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { describe, expect, it, vi } from "vitest";

import {
  buildCoreProductPlaces,
  filterJumpPlaces,
} from "@/features/jump/jump-places";
import { AboutSettingsPage } from "@/features/settings/about-settings-page";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { createTeamHubTestSeed } from "@/test/teamhub-seed";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { AgentProfileContent } from "./members/actor-profile";
import { AgentRowMenu } from "./room-nav-actions";
import { RoomSecondaryNavigation } from "./room-secondary-navigation";

describe("Agent export & migration entry points", () => {
  it("keeps Messages + menu clean without .linger-agent.zip import entry", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter initialEntries={[`/t/${tenantId}/rooms`]}>
            <RoomSecondaryNavigation
              onCloseMobile={vi.fn()}
              onCreateRoom={vi.fn()}
              rooms={runtime.seed.rooms}
              tenant={runtime.seed.tenant}
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const createChatBtn = await screen.findByRole("button", {
      name: "Create chat",
    });
    fireEvent.click(createChatBtn);

    const menuItems = await screen.findAllByRole("menuitem");
    expect(screen.getByRole("menuitem", { name: "New helper" })).toBeVisible();
    expect(
      screen.getByRole("menuitem", { name: "Create Agent" }),
    ).toBeVisible();
    expect(screen.getByRole("menuitem", { name: "Create Room" })).toBeVisible();
    expect(screen.getByRole("menuitem", { name: "New section" })).toBeVisible();
    expect(
      screen.getByRole("menuitem", { name: "Start a temporary chat" }),
    ).toBeVisible();
    expect(menuItems).toHaveLength(5);
    expect(
      menuItems.some((item) => item.textContent?.includes(".linger-agent.zip")),
    ).toBe(false);

    queryClient.clear();
  });

  it("offers Export Agent… inside the sidebar Agent row menu and opens the compact export modal", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const owner = createTeamHubTestSeed().identity.actors[0]!;
    runtime.server.on("GET", "/v0/tenants/{tenantId}/agents", () => ({
      items: [
        {
          actor: {
            id: "actor-agent-1",
            tenant_id: tenantId,
            kind: "agent",
            display_name: "Code Reviewer",
            created_at: "2026-12-01T00:00:00Z",
          },
          agent_management_id: "mgmt-1",
          agent_type: "general",
          description: "Reviews PRs.",
          configuration_revision: 1,
          instructions: "Review code carefully.",
          runtime: {
            model: "gpt-5.4",
            placement: {
              type: "local",
              computer_id: "comp-1",
              runtime_type: "codex",
              workspace_grant_id: "wg-1",
            },
          },
          skill_bindings: [],
          created_by: {
            id: owner.id,
            tenant_id: tenantId,
            kind: "human",
            display_name: owner.display_name,
          },
          created_at: "2026-12-01T00:00:00Z",
          updated_at: "2026-12-01T00:00:00Z",
          visibility_scope: "sponsor",
        },
      ],
      page: { has_more: false },
    }));

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter initialEntries={[`/t/${tenantId}/rooms`]}>
            <AgentRowMenu
              agentId="actor-agent-1"
              name="Code Reviewer"
              onTogglePin={vi.fn()}
              pinned={false}
              roomId="room-1"
              tenantId={tenantId}
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    fireEvent.click(
      await screen.findByRole("button", {
        name: "More actions for Code Reviewer",
      }),
    );

    const exportItem = await screen.findByRole("menuitem", {
      name: "Export assistant config…",
    });
    expect(exportItem).toBeVisible();
    fireEvent.click(exportItem);

    const modal = await screen.findByTestId("single-agent-export-dialog");
    expect(modal).toBeVisible();
    expect(modal).toHaveTextContent("Batch export or full-machine migration");

    queryClient.clear();
  });

  it("offers Export Agent… inside Agent details panel footer separated from Delete Agent", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const owner = createTeamHubTestSeed().identity.actors[0]!;
    const agentActor = {
      id: "actor-agent-2",
      tenant_id: tenantId,
      kind: "agent" as const,
      display_name: "Docs Gardener",
      created_at: "2026-12-01T00:00:00Z",
    };

    runtime.server.on("GET", "/v0/tenants/{tenantId}/agents", () => ({
      items: [
        {
          actor: agentActor,
          agent_management_id: "mgmt-2",
          agent_type: "general",
          description: "Keeps docs fresh.",
          configuration_revision: 1,
          instructions: "Maintain docs.",
          runtime: {
            model: "gpt-5.4",
            placement: {
              type: "local",
              computer_id: "comp-1",
              runtime_type: "codex",
              workspace_grant_id: "wg-1",
            },
          },
          skill_bindings: [],
          created_by: {
            id: owner.id,
            tenant_id: tenantId,
            kind: "human",
            display_name: owner.display_name,
          },
          created_at: "2026-12-01T00:00:00Z",
          updated_at: "2026-12-01T00:00:00Z",
          visibility_scope: "sponsor",
        },
      ],
      page: { has_more: false },
    }));
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/agent-availability",
      () => ({
        items: [],
      }),
    );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter initialEntries={[`/t/${tenantId}/rooms`]}>
            <AgentProfileContent actor={agentActor} tenantId={tenantId} />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const exportButton = await screen.findByRole("button", {
      name: "Export Agent…",
    });
    expect(exportButton).toBeVisible();
    expect(screen.getByRole("button", { name: "Remove Agent" })).toBeVisible();

    fireEvent.click(exportButton);
    expect(
      await screen.findByTestId("single-agent-export-dialog"),
    ).toBeVisible();

    queryClient.clear();
  });

  it("exposes a lightweight Data & Migration link in Settings › About and registers Jump keywords", async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter initialEntries={["/t/tenant-northstar/settings/about"]}>
          <Routes>
            <Route
              element={<AboutSettingsPage />}
              path="/t/:tenantId/settings/about"
            />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    );

    const migrationLink = await screen.findByTestId(
      "about-data-migration-link",
    );
    expect(migrationLink).toHaveAttribute(
      "href",
      "/t/tenant-northstar/settings/data",
    );

    const places = buildCoreProductPlaces("tenant-northstar");
    expect(
      filterJumpPlaces(places, "backup").some(
        (place) => place.path === "/t/tenant-northstar/settings/data",
      ),
    ).toBe(true);
    expect(
      filterJumpPlaces(places, "\u6362\u673a").some(
        (place) => place.path === "/t/tenant-northstar/settings/data",
      ),
    ).toBe(true);

    queryClient.clear();
  });
});
