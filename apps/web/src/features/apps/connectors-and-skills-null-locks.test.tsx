import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { createMemoryRouter, MemoryRouter, RouterProvider } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { AgentSkillsManager } from "@/features/skills/agent-skills-manager";
import { SkillsSettingsPage } from "@/features/skills/skills-settings-page";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubExternalApp,
  TeamHubExternalConnection,
} from "@/features/teamhub/teamhub-types";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { AgentConnectors } from "./agent-connectors";
import { AgentMcpServersSection } from "./agent-mcp-servers-section";
import { AppManageDialog } from "./app-manage-dialog";

function makeApp(): TeamHubExternalApp {
  return {
    allows_multiple_connections: true,
    availability: "available",
    capabilities: ["agent_tools"],
    description: "Email",
    display_name: "Gmail",
    key: "gmail",
  };
}

function makeConnection(): TeamHubExternalConnection {
  return {
    auto_reminders: false,
    created_at: "2026-12-10T00:00:00Z",
    default_write_policy: "auto",
    id: "conn_gmail_1",
    identity_label: "alice@example.com",
    provider: "gmail",
    reauthorizing: false,
    revision: 3,
    status: "active",
    updated_at: "2026-12-10T00:00:00Z",
  };
}

describe("Apps & Skills [null] resilience and same-frame double-click locks (#1767 / #1768)", () => {
  afterEach(() => {
    cleanup();
  });

  it("handles [null] apps and agent-grants in AgentConnectors and AppManageDialog and locks Allow Access to 1x", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const agentId = runtime.seed.tenantAgents[0]!.actor.id;

    runtime.server.on("GET", "/v0/external-apps", () => ({
      apps: [null, makeApp()],
    }));
    runtime.server.on("GET", "/v0/external-connections", () => ({
      connections: [null, makeConnection()],
    }));
    runtime.server.on(
      "GET",
      "/v0/external-connections/{externalConnectionId}/agent-grants",
      () => ({
        agents: [
          null,
          {
            agent_actor_id: agentId,
            display_name: "Codex",
            granted: false,
            tenant_id: tenantId,
            write_policy: "auto",
          },
        ],
      }),
    );

    let resolveGrant!: (v: unknown) => void;
    const grantSpy = vi.fn(
      () => new Promise((resolve) => (resolveGrant = resolve)),
    );
    runtime.server.on(
      "PUT",
      "/v0/external-connections/{externalConnectionId}/agent-grants/{agentActorId}",
      grantSpy,
    );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <AgentConnectors agentActorId={agentId} tenantId={tenantId} />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const toggle = await screen.findByRole("switch");
    fireEvent.click(toggle);
    fireEvent.click(toggle);
    await waitFor(() => expect(grantSpy).toHaveBeenCalledTimes(1));
    resolveGrant({
      agent_actor_id: agentId,
      granted: true,
      tenant_id: tenantId,
      write_policy: "auto",
    });
    cleanup();

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <AppManageDialog
            app={makeApp()}
            connections={[null as never, makeConnection()]}
            onClose={vi.fn()}
          />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const writePermsBtn = await screen.findByRole("button", {
      name: /Write permissions/i,
    });
    fireEvent.click(writePermsBtn);
    expect(
      await screen.findByText(/Default write policy/i),
    ).toBeInTheDocument();
  });

  it("handles [null] servers/shared_servers in AgentMcpServersSection", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const agentId = runtime.seed.tenantAgents[0]!.actor.id;

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/agents/{agentId}/mcp-servers",
      () => ({
        inherit_shared_mcps: true,
        servers: [null],
        shared_servers: [null],
      }),
    );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <AgentMcpServersSection agentId={agentId} tenantId={tenantId} />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(
      await screen.findByRole("checkbox", { name: /shared/i }),
    ).toBeInTheDocument();
  });

  it("handles [null] skill-bindings and skill-manifests and locks matrix skill bind to 1x", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const agentId = runtime.seed.tenantAgents[0]!.actor.id;
    const ownerActorId = runtime.seed.identity.actors[0]!.id;

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/agents/{agentId}/skill-bindings",
      ({ params }) => ({
        agent_actor_id: params.agentId,
        binding_version: 1,
        items: [null],
      }),
    );
    runtime.server.on("GET", "/v0/tenants/{tenantId}/skill-manifests", () => ({
      items: [
        null,
        {
          access_scope: "owner",
          availability: "active",
          config_schema: {},
          created_at: "2026-12-01T00:00:00Z",
          created_by_actor_id: ownerActorId,
          description: "Review pull requests.",
          file_count: 1,
          manifest_version: "1.0.0",
          name: "review-changes",
          owner_actor_id: ownerActorId,
          package_name: "review-changes",
          package_sha256: "a".repeat(64),
          size_bytes: 128,
          skill_id: "skill-review",
          tenant_id: tenantId,
          updated_at: "2026-12-01T00:00:00Z",
          updated_by_actor_id: ownerActorId,
        },
      ],
      page: { has_more: false },
    }));

    let resolveBind!: (v: unknown) => void;
    const bindSpy = vi.fn(
      () => new Promise((resolve) => (resolveBind = resolve)),
    );
    runtime.server.on(
      "PUT",
      "/v0/tenants/{tenantId}/agents/{agentId}/skill-bindings/{skillId}",
      bindSpy,
    );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <AgentSkillsManager agentId={agentId} tenantId={tenantId} />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );
    expect(
      await screen.findByRole("heading", { name: "Custom Skills" }),
    ).toBeInTheDocument();
    expect(screen.getByText("No custom Skills bound yet.")).toBeInTheDocument();
    cleanup();

    const router = createMemoryRouter(
      [
        {
          element: <SkillsSettingsPage />,
          path: "/t/:tenantId/settings/skills",
        },
      ],
      { initialEntries: [`/t/${tenantId}/settings/skills`] },
    );
    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <RouterProvider router={router} />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    fireEvent.click(
      await screen.findByRole("button", { name: /\/review-changes/i }),
    );
    const bindSwitches = await screen.findAllByRole("switch", {
      name: /Enable \/review-changes for/i,
    });
    const firstSwitch = bindSwitches[0]!;
    fireEvent.click(firstSwitch);
    fireEvent.click(firstSwitch);
    await waitFor(() => expect(bindSpy).toHaveBeenCalledTimes(1));
    resolveBind({
      agent_actor_id: agentId,
      binding_version: 2,
      config: {},
      enabled: true,
      id: "bind-1",
      skill: { manifest_version: "1.0.0", skill_id: "skill-review" },
      tenant_id: tenantId,
    });
  });
});
