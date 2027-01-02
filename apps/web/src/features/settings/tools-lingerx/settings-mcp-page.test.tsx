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

    // Secret in query param rejected (both ?token= and hyphenated ?api-key=).
    fireEvent.change(screen.getByLabelText("Server URL"), {
      target: { value: "https://mcp.example.com/v1?token=secret123" },
    });
    fireEvent.click(screen.getByTestId("mcp-shared-submit-btn"));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Bearer token field",
    );
    fireEvent.change(screen.getByLabelText("Server URL"), {
      target: { value: "https://mcp.example.com/v1?api-key=MOCK_QUERY" },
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

  it("clears Bearer token after transport switch + URL paste and clears Stdio args on uvx -> npx command switch (P1-1)", async () => {
    const runtime = createTestTeamHubRuntime();
    interface PostedSharedMcp {
      readonly name?: string;
      readonly transport?: string;
      readonly url?: string;
      readonly command?: string;
      readonly args?: string[];
      readonly headers?: Record<string, string>;
    }
    const posted: PostedSharedMcp[] = [];
    runtime.server.on("GET", "/v0/tenants/{tenantId}/mcp-servers", () => ({
      servers: [],
    }));
    runtime.server.on("POST", "/v0/tenants/{tenantId}/mcp-servers", (({
      body,
    }: {
      body: PostedSharedMcp;
    }) => {
      posted.push(body);
      return {
        mcp_server_id: `mcp_shared_${posted.length}`,
        scope: "tenant_shared" as const,
        name: body.name ?? "srv",
        transport: body.transport ?? "sse",
        url: body.url,
        command: body.command,
        args: body.args ?? [],
        allowed_tools: [],
        auth_configured: false,
        secret_previews: [],
        enabled: true,
        created_at: "2026-12-21T00:00:00Z",
        updated_at: "2026-12-21T00:00:00Z",
      };
    }) as never);

    renderMcpPage(runtime);
    fireEvent.click(await screen.findByTestId("mcp-add-shared-btn"));

    // 1. Fill URL A -> switch HTTP -> SSE -> fill Bearer for still-shown URL A -> paste same-origin different-path URL B -> submit.
    fireEvent.change(screen.getByLabelText("Server name"), {
      target: { value: "server-b" },
    });
    fireEvent.change(screen.getByLabelText("Server URL"), {
      target: { value: "https://gw.test/a/mcp" },
    });
    fireEvent.click(screen.getByLabelText("Transport"));
    fireEvent.click(await screen.findByRole("option", { name: "SSE" }));
    fireEvent.change(screen.getByLabelText("Bearer token (optional)"), {
      target: { value: "secret_token_a_after_sse" },
    });
    fireEvent.change(screen.getByLabelText("Server URL"), {
      target: { value: "https://gw.test/b/mcp" },
    });
    expect(screen.getByLabelText("Bearer token (optional)")).toHaveValue("");
    // Re-enter a token for /b/mcp, then change only trailing slash (/b/mcp -> /b/mcp/):
    // trailing slash differences are preserved by servers and must also clear credentials.
    fireEvent.change(screen.getByLabelText("Bearer token (optional)"), {
      target: { value: "secret_token_before_slash" },
    });
    fireEvent.change(screen.getByLabelText("Server URL"), {
      target: { value: "https://gw.test/b/mcp/" },
    });
    expect(screen.getByLabelText("Bearer token (optional)")).toHaveValue("");
    fireEvent.click(screen.getByTestId("mcp-shared-submit-btn"));

    await waitFor(() => expect(posted).toHaveLength(1));
    expect(posted[0]?.url).toBe("https://gw.test/b/mcp/");
    expect(posted[0]?.headers).toBeUndefined();

    // 2. Stdio uvx with --api-key arg -> switch command to npx -> args cleared before submit.
    fireEvent.click(await screen.findByTestId("mcp-add-shared-btn"));
    fireEvent.change(screen.getByLabelText("Server name"), {
      target: { value: "npx-clean" },
    });
    fireEvent.click(screen.getByLabelText("Transport"));
    fireEvent.click(
      await screen.findByRole("option", { name: "Stdio (local)" }),
    );
    fireEvent.click(screen.getByTestId("mcp-args-add-btn"));
    fireEvent.change(screen.getByTestId("mcp-arg-input-0"), {
      target: { value: "--api-key=OLD_UVX_SECRET" },
    });
    fireEvent.click(screen.getByLabelText("Executable command"));
    fireEvent.click(await screen.findByRole("option", { name: "npx" }));
    expect(screen.queryByTestId("mcp-arg-input-0")).toBeNull();

    fireEvent.click(screen.getByTestId("mcp-shared-submit-btn"));
    await waitFor(() => expect(posted).toHaveLength(2));
    expect(posted[1]).toEqual(
      expect.objectContaining({
        name: "npx-clean",
        transport: "stdio",
        command: "npx",
        args: [],
      }),
    );
  });

  it("stays fail-closed read-only while enterprise permission status is pending or errors with 503 (P2-2)", async () => {
    const runtime = createTestTeamHubRuntime();
    let resolveStatus!: (value: unknown) => void;
    let statusAttempt = 0;
    runtime.server.on("GET", "/v0/tenants/{tenantId}/mcp-servers", () => ({
      servers: [
        {
          mcp_server_id: "mcp_shared_1",
          scope: "tenant_shared" as const,
          name: "github-mcp",
          transport: "streamable_http" as const,
          url: "https://api.githubcopilot.com/mcp/",
          args: [],
          allowed_tools: [],
          auth_configured: false,
          secret_previews: [],
          enabled: true,
          created_at: "2026-12-21T00:00:00Z",
          updated_at: "2026-12-21T00:00:00Z",
        },
      ],
    }));
    runtime.server.on("GET", "/v0/tenants/{tenantId}/enterprise/status", () => {
      statusAttempt += 1;
      if (statusAttempt === 1) {
        return new Promise((resolve) => {
          resolveStatus = resolve;
        });
      }
      return teamHubErrorResponse(503, "UNAVAILABLE", "Enterprise status down");
    });

    renderMcpPage(runtime);
    expect(await screen.findByText("github-mcp")).toBeVisible();

    // While pending: fail-closed (no Add button, Delete disabled).
    expect(screen.queryByTestId("mcp-add-shared-btn")).toBeNull();
    expect(screen.getByTestId("mcp-shared-delete-mcp_shared_1")).toBeDisabled();

    // Resolve first attempt with 503 error response: stays fail-closed with alert + Retry.
    resolveStatus(
      teamHubErrorResponse(503, "UNAVAILABLE", "Enterprise status down"),
    );
    expect(
      await screen.findByTestId("mcp-permissions-error-notice"),
    ).toBeVisible();
    expect(screen.queryByTestId("mcp-add-shared-btn")).toBeNull();
    expect(screen.getByTestId("mcp-shared-delete-mcp_shared_1")).toBeDisabled();
  });

  it("disables Cancel buttons during submit and guards newer drafts against late POST completions (New P2)", async () => {
    const runtime = createTestTeamHubRuntime();
    let releaseCreate!: () => void;
    runtime.server.on("GET", "/v0/tenants/{tenantId}/mcp-servers", () => ({
      servers: [],
    }));
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/mcp-servers",
      () =>
        new Promise((resolve) => {
          releaseCreate = () =>
            resolve({
              mcp_server_id: "mcp_late_a",
              scope: "tenant_shared" as const,
              name: "server-a",
              transport: "streamable_http" as const,
              url: "https://server-a.example/mcp",
              args: [],
              allowed_tools: [],
              auth_configured: false,
              secret_previews: [],
              enabled: true,
              created_at: "2026-12-21T00:00:00Z",
              updated_at: "2026-12-21T00:00:00Z",
            });
        }),
    );

    renderMcpPage(runtime);
    fireEvent.click(await screen.findByTestId("mcp-add-shared-btn"));
    fireEvent.change(screen.getByLabelText("Server name"), {
      target: { value: "server-a" },
    });
    fireEvent.change(screen.getByLabelText("Server URL"), {
      target: { value: "https://server-a.example/mcp" },
    });
    fireEvent.click(screen.getByTestId("mcp-shared-submit-btn"));

    // Both header Cancel, footer Cancel, and all form fields are disabled while POST A is pending.
    await waitFor(() =>
      expect(screen.getByTestId("mcp-add-shared-btn")).toBeDisabled(),
    );
    expect(screen.getByTestId("mcp-shared-cancel-btn")).toBeDisabled();
    expect(screen.getByLabelText("Server name")).toBeDisabled();
    expect(screen.getByLabelText("Server URL")).toBeDisabled();
    expect(screen.getByLabelText("Bearer token (optional)")).toBeDisabled();
    expect(screen.getByLabelText("Transport")).toBeDisabled();

    // Switch away to By Agent and back to Shared (bumps draftGeneration), open a new draft B.
    fireEvent.click(screen.getByRole("tab", { name: "By Agent" }));
    fireEvent.click(screen.getByRole("tab", { name: "Workspace shared" }));
    fireEvent.click(await screen.findByTestId("mcp-add-shared-btn"));
    fireEvent.change(screen.getByLabelText("Server name"), {
      target: { value: "draft-server-b" },
    });

    // Late resolution of POST A must NOT clear or close draft B.
    releaseCreate();
    await waitFor(() =>
      expect(screen.getByLabelText("Server name")).toHaveValue(
        "draft-server-b",
      ),
    );
    expect(screen.getByTestId("mcp-shared-create-form")).toBeVisible();
  });

  it("redacts ENOENT on shared load, agents load, create, and delete failures", async () => {
    const enoent = "ENOENT: open /var/run/secret.sock";
    const runtime = createTestTeamHubRuntime();
    let listMode: "enoent" | "valid" = "enoent";
    runtime.server.on("GET", "/v0/tenants/{tenantId}/mcp-servers", () => {
      if (listMode === "enoent") {
        return teamHubErrorResponse(500, "STORAGE_UNAVAILABLE", enoent);
      }
      return {
        servers: [
          {
            mcp_server_id: "mcp_shared_1",
            scope: "tenant_shared" as const,
            name: "github-mcp",
            transport: "streamable_http" as const,
            url: "https://api.githubcopilot.com/mcp/",
            args: [],
            allowed_tools: [],
            auth_configured: false,
            secret_previews: [],
            enabled: true,
            created_at: "2026-12-21T00:00:00Z",
            updated_at: "2026-12-21T00:00:00Z",
          },
        ],
      };
    });
    runtime.server.on("POST", "/v0/tenants/{tenantId}/mcp-servers", () =>
      teamHubErrorResponse(500, "STORAGE_UNAVAILABLE", enoent),
    );
    runtime.server.on(
      "DELETE",
      "/v0/tenants/{tenantId}/mcp-servers/{mcpServerId}",
      () => teamHubErrorResponse(500, "STORAGE_UNAVAILABLE", enoent),
    );
    runtime.server.on("GET", "/v0/tenants/{tenantId}/agents", () =>
      teamHubErrorResponse(500, "STORAGE_UNAVAILABLE", enoent),
    );

    // 1. Shared list 500 ENOENT -> redacted localized fallback.
    renderMcpPage(runtime);
    const loadAlert = await screen.findByRole("alert");
    expect(loadAlert).toHaveTextContent("Could not load shared MCP servers.");
    expect(loadAlert.textContent).not.toMatch(/ENOENT|secret\.sock/i);

    // 2. Agents tab 500 ENOENT -> redacted localized fallback.
    fireEvent.click(screen.getByRole("tab", { name: "By Agent" }));
    const agentsAlert = await screen.findByRole("alert");
    expect(agentsAlert).toHaveTextContent("Could not load workspace Agents.");
    expect(agentsAlert.textContent).not.toMatch(/ENOENT|secret\.sock/i);
    cleanup();

    // 3. Create & Delete 500 ENOENT -> redacted localized fallbacks.
    listMode = "valid";
    renderMcpPage(runtime);
    expect(await screen.findByText("github-mcp")).toBeVisible();

    fireEvent.click(await screen.findByTestId("mcp-add-shared-btn"));
    fireEvent.change(screen.getByLabelText("Server name"), {
      target: { value: "linear-mcp" },
    });
    fireEvent.change(screen.getByLabelText("Server URL"), {
      target: { value: "https://mcp.linear.app/mcp" },
    });
    fireEvent.click(screen.getByTestId("mcp-shared-submit-btn"));
    const createAlert = await screen.findByRole("alert");
    expect(createAlert).toHaveTextContent(
      "Something went wrong on the server.",
    );
    expect(createAlert.textContent).not.toMatch(/ENOENT|secret\.sock/i);

    fireEvent.click(screen.getByTestId("mcp-shared-delete-mcp_shared_1"));
    const confirmDialog = await screen.findByRole("dialog");
    fireEvent.click(
      within(confirmDialog).getByRole("button", { name: "Delete server" }),
    );
    const deleteAlert = await within(confirmDialog).findByRole("alert");
    expect(deleteAlert).toHaveTextContent(
      "Something went wrong on the server.",
    );
    expect(deleteAlert.textContent).not.toMatch(/ENOENT|secret\.sock/i);
  });
});
