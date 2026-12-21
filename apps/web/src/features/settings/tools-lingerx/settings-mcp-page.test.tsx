// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { SettingsLayout } from "@/features/settings/settings-page";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { SettingsMcpPage } from "./settings-mcp-page";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function renderMcpPage(
  runtime: ReturnType<typeof createTestTeamHubRuntime>,
  initialEntry = "/t/tenant-northstar/settings/mcp",
) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const router = createMemoryRouter(
    [
      {
        path: "/t/:tenantId/settings",
        element: <SettingsLayout />,
        children: [{ path: "mcp", element: <SettingsMcpPage /> }],
      },
    ],
    { initialEntries: [initialEntry] },
  );

  return render(
    <QueryClientProvider client={queryClient}>
      <TeamHubRuntimeProvider runtime={runtime}>
        <RouterProvider router={router} />
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );
}

describe("SettingsMcpPage", () => {
  it("lists, creates, and deletes workspace-shared MCP servers with strictly one main landmark", async () => {
    const runtime = createTestTeamHubRuntime();
    let sharedServers = [
      {
        mcp_server_id: "mcp_shared_1",
        scope: "tenant_shared" as const,
        name: "GitHub MCP",
        transport: "streamable_http" as const,
        url: "https://api.githubcopilot.com/mcp/",
        args: [],
        allowed_tools: [],
        auth_configured: true,
        secret_previews: [
          {
            key: "Authorization",
            kind: "header" as const,
            masked_preview: "ghp_***",
          },
        ],
        enabled: true,
        created_at: "2026-12-01T00:00:00Z",
        updated_at: "2026-12-01T00:00:00Z",
      },
    ];

    const createSpy = vi.fn(
      ({
        body,
      }: {
        body: {
          name?: string;
          transport?: string;
          url?: string;
          headers?: unknown;
        };
      }) => {
        const created = {
          mcp_server_id: "mcp_shared_2",
          scope: "tenant_shared" as const,
          name: body.name ?? "",
          transport: (body.transport ?? "streamable_http") as "streamable_http",
          url: body.url ?? "",
          args: [],
          allowed_tools: [],
          auth_configured: Boolean(body.headers),
          secret_previews: [],
          enabled: true,
          created_at: "2026-12-21T00:00:00Z",
          updated_at: "2026-12-21T00:00:00Z",
        };
        sharedServers = [...sharedServers, created];
        return created;
      },
    );
    const deleteSpy = vi.fn(
      ({ params }: { params: { mcpServerId: string } }) => {
        sharedServers = sharedServers.filter(
          (item) => item.mcp_server_id !== params.mcpServerId,
        );
        return undefined;
      },
    );

    runtime.server.on("GET", "/v0/tenants/{tenantId}/mcp-servers", () => ({
      servers: sharedServers,
    }));
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/mcp-servers",
      createSpy as never,
    );
    runtime.server.on(
      "DELETE",
      "/v0/tenants/{tenantId}/mcp-servers/{mcpServerId}",
      deleteSpy as never,
    );

    renderMcpPage(runtime);

    expect(
      await screen.findByRole("heading", { level: 1, name: "MCP" }),
    ).toBeVisible();
    expect(screen.getAllByRole("main")).toHaveLength(1);
    expect(await screen.findByText("GitHub MCP")).toBeVisible();
    expect(screen.getByText("Auth configured")).toBeVisible();
    expect(screen.queryByTestId("mcp-enterprise-disabled-banner")).toBeNull();
    expect(screen.getByTestId("mcp-add-shared-btn")).toBeVisible();

    // Create a new workspace-shared HTTP MCP server.
    fireEvent.click(screen.getByTestId("mcp-add-shared-btn"));
    fireEvent.change(screen.getByLabelText("Server name"), {
      target: { value: "Linear MCP" },
    });
    fireEvent.change(screen.getByLabelText("Server URL"), {
      target: { value: "https://mcp.linear.app/mcp" },
    });
    fireEvent.click(screen.getByTestId("mcp-shared-submit-btn"));

    await waitFor(() => expect(createSpy).toHaveBeenCalledTimes(1));
    expect(await screen.findByText("Linear MCP")).toBeVisible();

    // Delete with confirmation dialog.
    fireEvent.click(screen.getByTestId("mcp-shared-delete-mcp_shared_1"));
    const dialog = await screen.findByRole("dialog", {
      name: "Delete shared MCP server?",
    });
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Delete server" }),
    );

    await waitFor(() => expect(deleteSpy).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.queryByText("GitHub MCP")).toBeNull());
  });

  it("shows Enterprise warning banner and hides Add server when allow_external_mcp is false", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/tenants/{tenantId}/mcp-servers", () => ({
      servers: [],
    }));
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/enterprise/security-policy",
      () => ({
        org_id: "org_northstar",
        tenant_id: "tenant-northstar",
        policy_version: 1,
        airgap_zero_egress: false,
        block_public_cloud_models: false,
        allowed_model_providers: [],
        allowed_egress_cidrs: [],
        allow_external_mcp: false,
        allowed_mcp_servers: [],
        allow_skill_external_install: true,
        allow_mobile_relay: true,
        allow_webhook_outbound: true,
        dlp_redact_secrets: false,
        audit_retention_days: 90,
        require_sso_login: false,
        locked_fields: [],
        custom_rules: {},
        updated_at: "2026-12-20T00:00:00Z",
      }),
    );

    renderMcpPage(runtime);

    expect(
      await screen.findByTestId("mcp-enterprise-disabled-banner"),
    ).toBeVisible();
    expect(screen.queryByTestId("mcp-add-shared-btn")).toBeNull();
  });

  it("switches to the By Agent tab and mounts AgentMcpServersSection", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/tenants/{tenantId}/mcp-servers", () => ({
      servers: [],
    }));

    renderMcpPage(runtime, "/t/tenant-northstar/settings/mcp?tab=agents");

    expect(await screen.findByLabelText("Select Agent")).toBeVisible();
    expect(
      await screen.findByText("Inherit shared workspace MCP servers"),
    ).toBeVisible();
    expect(screen.getByText("External MCP servers")).toBeVisible();
  });
});
