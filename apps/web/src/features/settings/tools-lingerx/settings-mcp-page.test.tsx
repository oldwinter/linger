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
import { teamHubErrorResponse } from "@/test/teamhub-test-server";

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
        name: "github-mcp",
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
    expect(await screen.findByText("github-mcp")).toBeVisible();
    expect(screen.getByText("Auth configured")).toBeVisible();
    expect(screen.queryByTestId("mcp-enterprise-disabled-banner")).toBeNull();
    expect(screen.getByTestId("mcp-add-shared-btn")).toBeVisible();

    // Create a new workspace-shared HTTP MCP server with a valid slug.
    fireEvent.click(screen.getByTestId("mcp-add-shared-btn"));
    fireEvent.change(screen.getByLabelText("Server name"), {
      target: { value: "linear-mcp" },
    });
    fireEvent.change(screen.getByLabelText("Server URL"), {
      target: { value: "https://mcp.linear.app/mcp" },
    });
    fireEvent.click(screen.getByTestId("mcp-shared-submit-btn"));

    await waitFor(() => expect(createSpy).toHaveBeenCalledTimes(1));
    expect(await screen.findByText("linear-mcp")).toBeVisible();

    // Delete with confirmation dialog.
    fireEvent.click(screen.getByTestId("mcp-shared-delete-mcp_shared_1"));
    const dialog = await screen.findByRole("dialog", {
      name: "Delete shared MCP server?",
    });
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Delete server" }),
    );

    await waitFor(() => expect(deleteSpy).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.queryByText("github-mcp")).toBeNull());
  });

  it("clears entered Bearer tokens on cancel, origin change, and transport switch (P1-1)", async () => {
    const runtime = createTestTeamHubRuntime();
    interface CreateMcpBody {
      readonly name?: string;
      readonly url?: string;
      readonly args?: string[];
      readonly headers?: Record<string, string>;
      readonly transport?: string;
    }
    const postedBodies: CreateMcpBody[] = [];

    runtime.server.on("GET", "/v0/tenants/{tenantId}/mcp-servers", () => ({
      servers: [],
    }));
    runtime.server.on("POST", "/v0/tenants/{tenantId}/mcp-servers", (({
      body,
    }: {
      body: CreateMcpBody;
    }) => {
      postedBodies.push(body);
      return {
        mcp_server_id: "mcp_shared_clean",
        scope: "tenant_shared" as const,
        name: typeof body.name === "string" ? body.name : "server-b",
        transport: "streamable_http" as const,
        url: typeof body.url === "string" ? body.url : "",
        args: [],
        allowed_tools: [],
        auth_configured: false,
        secret_previews: [],
        enabled: true,
        created_at: "2026-12-21T00:00:00Z",
        updated_at: "2026-12-21T00:00:00Z",
      };
    }) as never);

    renderMcpPage(runtime);
    await screen.findByText("No workspace-shared MCP servers configured yet.");

    // Enter server A with Bearer token, then cancel via form Cancel button.
    fireEvent.click(screen.getByTestId("mcp-add-shared-btn"));
    fireEvent.change(screen.getByLabelText("Server name"), {
      target: { value: "server-a" },
    });
    fireEvent.change(screen.getByLabelText("Server URL"), {
      target: { value: "https://server-a.example/mcp" },
    });
    fireEvent.change(screen.getByLabelText("Bearer token (optional)"), {
      target: { value: "secret_token_from_server_a" },
    });
    fireEvent.click(screen.getByTestId("mcp-shared-cancel-btn"));

    // Reopen for server B without setting a token: POST must NOT include Authorization.
    fireEvent.click(screen.getByTestId("mcp-add-shared-btn"));
    expect(screen.getByLabelText("Bearer token (optional)")).toHaveValue("");
    fireEvent.change(screen.getByLabelText("Server name"), {
      target: { value: "server-b" },
    });
    fireEvent.change(screen.getByLabelText("Server URL"), {
      target: { value: "https://server-b.example/mcp" },
    });
    fireEvent.change(screen.getByLabelText("Bearer token (optional)"), {
      target: { value: "token_origin_b" },
    });

    // Changing endpoint origin clears Bearer token immediately.
    fireEvent.change(screen.getByLabelText("Server URL"), {
      target: { value: "https://server-c.example/mcp" },
    });
    expect(screen.getByLabelText("Bearer token (optional)")).toHaveValue("");

    // Submit server B/C and verify zero stale Authorization header was sent.
    fireEvent.click(screen.getByTestId("mcp-shared-submit-btn"));
    await waitFor(() => expect(postedBodies).toHaveLength(1));
    expect(postedBodies[0]).not.toHaveProperty("headers");
  });

  it("redacts URL query parameters and Stdio CLI args from rendered DOM across Shared and By Agent views (P1-2)", async () => {
    const runtime = createTestTeamHubRuntime();
    const leakyHttp = {
      mcp_server_id: "mcp_http_leaky",
      scope: "tenant_shared" as const,
      name: "docs-http",
      transport: "streamable_http" as const,
      url: "https://docs.example.com/mcp?token=MOCK_QUERY_SECRET#frag",
      args: [],
      allowed_tools: [],
      auth_configured: true,
      secret_previews: [],
      enabled: true,
      created_at: "2026-12-01T00:00:00Z",
      updated_at: "2026-12-01T00:00:00Z",
    };
    const leakyStdio = {
      mcp_server_id: "mcp_stdio_leaky",
      scope: "tenant_shared" as const,
      name: "fetch-stdio",
      transport: "stdio" as const,
      command: "uvx",
      args: ["mcp-server-fetch", "--api-key", "MOCK_ARG_SECRET"],
      allowed_tools: [],
      auth_configured: false,
      secret_previews: [],
      enabled: true,
      created_at: "2026-12-01T00:00:00Z",
      updated_at: "2026-12-01T00:00:00Z",
    };

    runtime.server.on("GET", "/v0/tenants/{tenantId}/mcp-servers", () => ({
      servers: [leakyHttp, leakyStdio],
    }));
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/agents/{agentId}/mcp-servers",
      () => ({
        inherit_shared_mcps: true,
        servers: [
          {
            ...leakyHttp,
            mcp_server_id: "mcp_agent_http",
            scope: "agent" as const,
            name: "agent-docs",
          },
          {
            ...leakyStdio,
            mcp_server_id: "mcp_agent_stdio",
            scope: "agent" as const,
            name: "agent-stdio",
          },
        ],
        shared_servers: [],
      }),
    );

    const { container } = renderMcpPage(runtime);
    expect(await screen.findByText("docs-http")).toBeVisible();
    expect(screen.getByText("https://docs.example.com/mcp")).toBeVisible();
    expect(screen.getByText("uvx")).toBeVisible();
    expect(screen.getByText("3 args hidden")).toBeVisible();
    expect(container.textContent).not.toContain("MOCK_QUERY_SECRET");
    expect(container.textContent).not.toContain("MOCK_ARG_SECRET");

    // Switch to By Agent view and confirm identical redaction.
    fireEvent.click(screen.getByRole("tab", { name: "By Agent" }));
    expect(await screen.findByText("agent-docs")).toBeVisible();
    expect(screen.getByText("https://docs.example.com/mcp")).toBeVisible();
    expect(screen.getByText("uvx")).toBeVisible();
    expect(container.textContent).not.toContain("MOCK_QUERY_SECRET");
    expect(container.textContent).not.toContain("MOCK_ARG_SECRET");
  });

  it("applies Enterprise allowlist_only precedence when allow_external_mcp is false with allowed_mcp_servers (P2-1)", async () => {
    const runtime = createTestTeamHubRuntime();
    const createSpy = vi.fn(({ body }: { body: { name?: string } }) => ({
      mcp_server_id: "mcp_allow_1",
      scope: "tenant_shared" as const,
      name: body.name ?? "github-mcp",
      transport: "streamable_http" as const,
      url: "https://api.githubcopilot.com/mcp",
      args: [],
      allowed_tools: [],
      auth_configured: false,
      secret_previews: [],
      enabled: true,
      created_at: "2026-12-21T00:00:00Z",
      updated_at: "2026-12-21T00:00:00Z",
    }));
    runtime.server.on("GET", "/v0/tenants/{tenantId}/mcp-servers", () => ({
      servers: [],
    }));
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/mcp-servers",
      createSpy as never,
    );
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/enterprise/security-policy",
      () => ({
        org_id: "org_northstar",
        tenant_id: "tenant-northstar",
        policy_version: 2,
        airgap_zero_egress: false,
        block_public_cloud_models: false,
        allowed_model_providers: [],
        allowed_egress_cidrs: [],
        allow_external_mcp: false,
        allowed_mcp_servers: ["github-mcp"],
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

    // Allowlist mode keeps Add server enabled and shows allowlist banner.
    expect(
      await screen.findByTestId("mcp-enterprise-allowlist-banner"),
    ).toBeVisible();
    expect(screen.queryByTestId("mcp-enterprise-disabled-banner")).toBeNull();

    fireEvent.click(screen.getByTestId("mcp-add-shared-btn"));
    fireEvent.change(screen.getByLabelText("Server name"), {
      target: { value: "unlisted-mcp" },
    });
    fireEvent.change(screen.getByLabelText("Server URL"), {
      target: { value: "https://unlisted.example/mcp" },
    });
    fireEvent.click(screen.getByTestId("mcp-shared-submit-btn"));
    expect(await screen.findByRole("alert")).toHaveTextContent("github-mcp");
    expect(createSpy).not.toHaveBeenCalled();

    // Allowlisted server name succeeds.
    fireEvent.change(screen.getByLabelText("Server name"), {
      target: { value: "github-mcp" },
    });
    fireEvent.click(screen.getByTestId("mcp-shared-submit-btn"));
    await waitFor(() => expect(createSpy).toHaveBeenCalledTimes(1));
  });

  it("shows Enterprise disabled banner and hides Add server across tabs when disabled (P2-1)", async () => {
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

    // By Agent tab also hides Add MCP server under disabled policy.
    fireEvent.click(screen.getByRole("tab", { name: "By Agent" }));
    expect(
      await screen.findByText("Inherit shared workspace MCP servers"),
    ).toBeVisible();
    expect(screen.queryByRole("button", { name: "Add MCP server" })).toBeNull();
  });

  it("enforces read-only shared MCP state for non-admin Enterprise members (P2-2)", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/tenants/{tenantId}/mcp-servers", () => ({
      servers: [
        {
          mcp_server_id: "mcp_shared_1",
          scope: "tenant_shared" as const,
          name: "github-mcp",
          transport: "streamable_http" as const,
          url: "https://api.githubcopilot.com/mcp",
          args: [],
          allowed_tools: [],
          auth_configured: false,
          secret_previews: [],
          enabled: true,
          created_at: "2026-12-01T00:00:00Z",
          updated_at: "2026-12-01T00:00:00Z",
        },
      ],
    }));
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/enterprise/status",
      () => ({
        enterprise_mode: true,
        caller_role: "member" as const,
        edition: "enterprise" as const,
        organization: {
          org_id: "org_northstar",
          slug: "northstar",
          name: "Northstar Org",
          created_at: "2026-01-01T00:00:00Z",
          updated_at: "2026-01-01T00:00:00Z",
        },
        license: {
          edition: "enterprise" as const,
          state: "active" as const,
          allow_admin_write: false,
          allow_license_install: false,
          modules: {
            enterprise_rbac: true,
            enterprise_sso: true,
            enterprise_policy: true,
            enterprise_audit: true,
            enterprise_inference: true,
          },
        },
      }),
    );

    renderMcpPage(runtime);
    expect(await screen.findByText("github-mcp")).toBeVisible();
    expect(screen.getByTestId("mcp-shared-readonly-notice")).toBeVisible();
    expect(screen.queryByTestId("mcp-add-shared-btn")).toBeNull();
    expect(screen.getByTestId("mcp-shared-delete-mcp_shared_1")).toBeDisabled();
  });

  it("validates server slug, reserved names, HTTPS URL, secret query params, and preserves spaces in per-row Stdio args (P2-3)", async () => {
    const runtime = createTestTeamHubRuntime();
    const createSpy = vi.fn(
      ({ body }: { body: { name?: string; args?: string[] } }) => ({
        mcp_server_id: "mcp_stdio_ok",
        scope: "tenant_shared" as const,
        name: typeof body.name === "string" ? body.name : "local-fetch",
        transport: "stdio" as const,
        command: "uvx",
        args: Array.isArray(body.args) ? body.args : [],
        allowed_tools: [],
        auth_configured: false,
        secret_previews: [],
        enabled: true,
        created_at: "2026-12-21T00:00:00Z",
        updated_at: "2026-12-21T00:00:00Z",
      }),
    );
    runtime.server.on("GET", "/v0/tenants/{tenantId}/mcp-servers", () => ({
      servers: [],
    }));
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/mcp-servers",
      createSpy as never,
    );

    renderMcpPage(runtime);
    await screen.findByText("No workspace-shared MCP servers configured yet.");

    fireEvent.click(screen.getByTestId("mcp-add-shared-btn"));

    // Invalid name with spaces rejected.
    fireEvent.change(screen.getByLabelText("Server name"), {
      target: { value: "GitHub MCP" },
    });
    fireEvent.change(screen.getByLabelText("Server URL"), {
      target: { value: "https://mcp.example.com/v1" },
    });
    fireEvent.click(screen.getByTestId("mcp-shared-submit-btn"));
    expect(await screen.findByRole("alert")).toHaveTextContent("letters");

    // Reserved name rejected.
    fireEvent.change(screen.getByLabelText("Server name"), {
      target: { value: "computer" },
    });
    fireEvent.click(screen.getByTestId("mcp-shared-submit-btn"));
    expect(await screen.findByRole("alert")).toHaveTextContent("reserved");

    // Non-HTTPS URL rejected.
    fireEvent.change(screen.getByLabelText("Server name"), {
      target: { value: "github-mcp" },
    });
    fireEvent.change(screen.getByLabelText("Server URL"), {
      target: { value: "http://mcp.example.com/v1" },
    });
    fireEvent.click(screen.getByTestId("mcp-shared-submit-btn"));
    expect(await screen.findByRole("alert")).toHaveTextContent("https://");

    // Secret in query param rejected.
    fireEvent.change(screen.getByLabelText("Server URL"), {
      target: { value: "https://mcp.example.com/v1?token=secret123" },
    });
    fireEvent.click(screen.getByTestId("mcp-shared-submit-btn"));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Bearer token field",
    );
    expect(createSpy).not.toHaveBeenCalled();

    // Switch to Stdio and add two structured args, including a path with spaces.
    fireEvent.click(screen.getByLabelText("Transport"));
    fireEvent.click(
      await screen.findByRole("option", { name: "Stdio (local)" }),
    );
    fireEvent.click(screen.getByTestId("mcp-args-add-btn"));
    fireEvent.click(screen.getByTestId("mcp-args-add-btn"));
    fireEvent.change(screen.getByTestId("mcp-arg-input-0"), {
      target: { value: "mcp-server-filesystem" },
    });
    fireEvent.change(screen.getByTestId("mcp-arg-input-1"), {
      target: { value: "/Users/My Docs/Vault" },
    });
    fireEvent.click(screen.getByTestId("mcp-shared-submit-btn"));

    await waitFor(() => expect(createSpy).toHaveBeenCalledTimes(1));
    expect(createSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        body: {
          name: "github-mcp",
          transport: "stdio",
          command: "uvx",
          args: ["mcp-server-filesystem", "/Users/My Docs/Vault"],
          enabled: true,
        },
      }),
    );
  });

  it("shows error with retry instead of fake empty state when agents query fails on By Agent tab (P2-11)", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/tenants/{tenantId}/mcp-servers", () => ({
      servers: [],
    }));
    let failAgents = true;
    runtime.server.on("GET", "/v0/tenants/{tenantId}/agents", () => {
      if (failAgents) {
        return teamHubErrorResponse(500, "INTERNAL_ERROR", "Agent list down");
      }
      return {
        items: runtime.seed.tenantAgents,
      };
    });

    renderMcpPage(runtime, "/t/tenant-northstar/settings/mcp?tab=agents");
    expect(await screen.findByRole("alert")).toBeVisible();
    expect(
      screen.queryByText("No active Agents available in this workspace."),
    ).toBeNull();

    failAgents = false;
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByLabelText("Select Agent")).toBeVisible();
    expect(
      await screen.findByText("Inherit shared workspace MCP servers"),
    ).toBeVisible();
  });
});
