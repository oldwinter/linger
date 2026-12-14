import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";

import { AgentMcpServersSection } from "./agent-mcp-servers-section";

function renderSection(runtime = createTestTeamHubRuntime()) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={queryClient}>
      <TeamHubRuntimeProvider runtime={runtime}>
        <AgentMcpServersSection
          tenantId="tenant-northstar"
          agentId="agent-codex"
        />
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );
  return { runtime };
}

describe("AgentMcpServersSection", () => {
  afterEach(() => {
    cleanup();
    resetLanguageForTest();
  });

  it("renders a single region landmark and wraps empty-state copy without truncation across states and locales", async () => {
    const runtime = createTestTeamHubRuntime();
    renderSection(runtime);

    // Loading state also exposes exactly one region landmark.
    expect(
      screen.getAllByRole("region", { name: "External MCP servers" }),
    ).toHaveLength(1);

    const emptyCopy = await screen.findByText(
      "No external MCP servers configured for this Agent.",
    );
    expect(emptyCopy).toBeVisible();
    expect(emptyCopy).not.toHaveClass("truncate");
    expect(
      screen.getByText("Inherit shared workspace MCP servers"),
    ).not.toHaveClass("truncate");

    const regions = screen.getAllByRole("region", {
      name: "External MCP servers",
    });
    expect(regions).toHaveLength(1);
    expect(
      regions[0]!.querySelectorAll(
        'section[aria-label="External MCP servers"], [role="region"][aria-label="External MCP servers"]',
      ),
    ).toHaveLength(0);

    // zh-CN locale keeps a single landmark and non-truncated empty copy.
    await setLanguage("zh-CN");
    const zhEmpty = await screen.findByText(zhCN.agentMcpServers.empty);
    expect(zhEmpty).toBeVisible();
    expect(zhEmpty).not.toHaveClass("truncate");
    expect(
      screen.getAllByRole("region", {
        name: zhCN.agentMcpServers.sectionTitle,
      }),
    ).toHaveLength(1);
  });

  it("exposes a single region landmark when loading MCP servers fails", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/agents/{agentId}/mcp-servers",
      () => teamHubErrorResponse(500, "INTERNAL_ERROR", "MCP lookup failed"),
    );
    renderSection(runtime);

    expect(await screen.findByRole("alert")).toBeVisible();
    expect(
      screen.getAllByRole("region", { name: "External MCP servers" }),
    ).toHaveLength(1);
  });

  it("adds an HTTP MCP server with masked secret preview, toggles inheritance, and deletes the server", async () => {
    renderSection();

    expect(
      await screen.findByText(
        "No external MCP servers configured for this Agent.",
      ),
    ).toBeVisible();

    const inheritToggle = screen.getByLabelText(
      "Inherit shared workspace MCP servers",
    );
    expect(inheritToggle).not.toBeChecked();
    fireEvent.click(inheritToggle);
    await waitFor(() => expect(inheritToggle).toBeChecked());

    fireEvent.click(screen.getByRole("button", { name: "Add MCP server" }));
    fireEvent.change(screen.getByLabelText("Server name"), {
      target: { value: "github-tools" },
    });
    fireEvent.change(screen.getByLabelText("HTTPS endpoint URL"), {
      target: { value: "https://mcp.github.example/v1" },
    });
    fireEvent.change(
      screen.getByLabelText("Bearer token (optional, write-only)"),
      {
        target: { value: "ghp_super_secret_token_9999" },
      },
    );
    fireEvent.click(screen.getByRole("button", { name: "Save server" }));

    expect(await screen.findByText("github-tools")).toBeVisible();
    const authBadge = screen.getByText("Auth configured");
    expect(authBadge).toBeVisible();
    expect(authBadge).toHaveClass("text-app-success");
    expect(authBadge.className).not.toMatch(/\bdark:/u);
    // Plaintext secret is never rendered; only the redacted preview appears.
    expect(screen.queryByText(/ghp_super_secret_token_9999/)).toBeNull();
    expect(screen.getByText(/Authorization: Bear\*\*\*9999/)).toBeVisible();

    const removeButton = screen.getByRole("button", {
      name: "Remove github-tools",
    });
    expect(removeButton).toHaveAttribute("data-voice-risk", "never");

    // Clicking remove opens confirmation dialog; cancelling keeps the server.
    fireEvent.click(removeButton);
    const cancelDialog = await screen.findByRole("dialog", {
      name: "Remove MCP server “github-tools”?",
    });
    fireEvent.click(
      within(cancelDialog).getByRole("button", { name: "Cancel" }),
    );
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(screen.getByText("github-tools")).toBeVisible();

    // Confirming permanently deletes the server.
    fireEvent.click(removeButton);
    const confirmDialog = await screen.findByRole("dialog", {
      name: "Remove MCP server “github-tools”?",
    });
    fireEvent.click(
      within(confirmDialog).getByRole("button", { name: "Remove server" }),
    );
    await waitFor(() =>
      expect(
        screen.getByText("No external MCP servers configured for this Agent."),
      ).toBeVisible(),
    );
  });

  it("labels unknown forward-compatible transport enums safely instead of Stdio (#1333)", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/agents/{agentId}/mcp-servers",
      () => ({
        inherit_shared_mcps: false,
        servers: [
          {
            auth_configured: false,
            enabled: true,
            mcp_server_id: "mcp-ws-1",
            name: "Realtime Mesh MCP",
            secret_previews: [],
            transport: "websocket" as "streamable_http",
            url: "wss://mesh.linger.example/mcp",
          },
          {
            auth_configured: false,
            command: "uvx",
            args: ["mcp-server-git"],
            enabled: true,
            mcp_server_id: "mcp-stdio-1",
            name: "Git Stdio MCP",
            secret_previews: [],
            transport: "stdio",
          },
          {
            auth_configured: false,
            enabled: true,
            mcp_server_id: "mcp-empty-1",
            name: "Unset Transport MCP",
            secret_previews: [],
            transport: "" as "streamable_http",
            url: "https://unset.example/mcp",
          },
        ],
        shared_servers: [],
      }),
    );

    renderSection(runtime);
    expect(await screen.findByText("Realtime Mesh MCP")).toBeVisible();
    expect(screen.getByText("wss://mesh.linger.example/mcp")).toBeVisible();
    expect(screen.getByText("Other (websocket)")).toBeVisible();
    expect(screen.getByText("Unknown transport")).toBeVisible();
    // Only the explicit stdio row carries the Stdio label.
    expect(screen.getAllByText("Stdio")).toHaveLength(1);

    await setLanguage("zh-CN");
    expect(
      await screen.findByText(
        zhCN.agentMcpServers.transportCustom.replace(
          "{transport}",
          "websocket",
        ),
      ),
    ).toBeVisible();
    expect(
      screen.getByText(zhCN.agentMcpServers.transportUnknown),
    ).toBeVisible();
    expect(screen.getAllByText("Stdio")).toHaveLength(1);
  });

  it("blocks same-frame rapid double-clicks on create, inherit, toggle, and delete MCP server mutations (#1333)", async () => {
    const runtime = createTestTeamHubRuntime();
    let inheritShared = false;
    let servers: Array<{
      auth_configured: boolean;
      enabled: boolean;
      mcp_server_id: string;
      name: string;
      secret_previews: [];
      transport: "streamable_http";
      url: string;
    }> = [];

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/agents/{agentId}/mcp-servers",
      () => ({
        inherit_shared_mcps: inheritShared,
        servers,
        shared_servers: [],
      }),
    );

    let releaseInherit!: () => void;
    const inheritSpy = vi.fn(({ body }) => {
      const next = Boolean(
        (body as { inherit_shared_mcps: boolean }).inherit_shared_mcps,
      );
      return new Promise((resolve) => {
        releaseInherit = () => {
          inheritShared = next;
          resolve({ inherit_shared_mcps: next });
        };
      });
    });
    runtime.server.on(
      "PATCH",
      "/v0/tenants/{tenantId}/agents/{agentId}/mcp-settings",
      inheritSpy,
    );

    let releaseCreate!: () => void;
    const createSpy = vi.fn(({ body }) => {
      const payload = body as {
        enabled: boolean;
        name: string;
        transport: "streamable_http";
        url: string;
      };
      return new Promise((resolve) => {
        releaseCreate = () => {
          const created = {
            auth_configured: false,
            enabled: payload.enabled,
            mcp_server_id: `mcp-${servers.length + 1}`,
            name: payload.name,
            secret_previews: [] as [],
            transport: payload.transport,
            url: payload.url,
          };
          servers = [...servers, created];
          resolve(created);
        };
      });
    });
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/agents/{agentId}/mcp-servers",
      createSpy,
    );

    let releaseToggle!: () => void;
    const toggleSpy = vi.fn(({ body, params }) => {
      const nextEnabled = Boolean((body as { enabled: boolean }).enabled);
      return new Promise((resolve) => {
        releaseToggle = () => {
          servers = servers.map((item) =>
            item.mcp_server_id === params.mcpServerId
              ? { ...item, enabled: nextEnabled }
              : item,
          );
          resolve(servers[0]);
        };
      });
    });
    runtime.server.on(
      "PATCH",
      "/v0/tenants/{tenantId}/agents/{agentId}/mcp-servers/{mcpServerId}",
      toggleSpy,
    );

    let releaseDelete!: () => void;
    const deleteSpy = vi.fn(({ params }) => {
      return new Promise<undefined>((resolve) => {
        releaseDelete = () => {
          servers = servers.filter(
            (item) => item.mcp_server_id !== params.mcpServerId,
          );
          resolve(undefined);
        };
      });
    });
    runtime.server.on(
      "DELETE",
      "/v0/tenants/{tenantId}/agents/{agentId}/mcp-servers/{mcpServerId}",
      deleteSpy,
    );

    renderSection(runtime);
    expect(
      await screen.findByText(
        "No external MCP servers configured for this Agent.",
      ),
    ).toBeVisible();

    // 1. Rapid double-click on inherit shared toggle fires only one PATCH.
    const inheritToggle = screen.getByLabelText(
      "Inherit shared workspace MCP servers",
    );
    fireEvent.click(inheritToggle);
    fireEvent.click(inheritToggle);
    await waitFor(() => expect(inheritSpy).toHaveBeenCalledTimes(1));
    releaseInherit();
    await waitFor(() => expect(inheritToggle).toBeChecked());
    expect(inheritSpy).toHaveBeenCalledTimes(1);

    // 2. Rapid double-click on Save server fires only one POST.
    fireEvent.click(screen.getByRole("button", { name: "Add MCP server" }));
    fireEvent.change(screen.getByLabelText("Server name"), {
      target: { value: "Chaos Dup MCP" },
    });
    fireEvent.change(screen.getByLabelText("HTTPS endpoint URL"), {
      target: { value: "https://chaos.example/mcp" },
    });
    const saveButton = screen.getByRole("button", { name: "Save server" });
    fireEvent.click(saveButton);
    fireEvent.click(saveButton);
    await waitFor(() => expect(createSpy).toHaveBeenCalledTimes(1));
    releaseCreate();
    expect(await screen.findByText("Chaos Dup MCP")).toBeVisible();
    expect(screen.getAllByText("Chaos Dup MCP")).toHaveLength(1);
    expect(createSpy).toHaveBeenCalledTimes(1);

    // 3. Rapid double-click on Enable/Disable fires only one PATCH.
    const toggleButton = screen.getByRole("button", {
      name: "Disable Chaos Dup MCP",
    });
    fireEvent.click(toggleButton);
    fireEvent.click(toggleButton);
    await waitFor(() => expect(toggleSpy).toHaveBeenCalledTimes(1));
    releaseToggle();
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Enable Chaos Dup MCP" }),
      ).toBeVisible(),
    );
    expect(toggleSpy).toHaveBeenCalledTimes(1);

    // 4. Rapid double-click on Remove confirm fires only one DELETE.
    fireEvent.click(
      screen.getByRole("button", { name: "Remove Chaos Dup MCP" }),
    );
    const confirmDialog = await screen.findByRole("dialog", {
      name: "Remove MCP server “Chaos Dup MCP”?",
    });
    const confirmRemove = within(confirmDialog).getByRole("button", {
      name: "Remove server",
    });
    fireEvent.click(confirmRemove);
    fireEvent.click(confirmRemove);
    await waitFor(() => expect(deleteSpy).toHaveBeenCalledTimes(1));
    releaseDelete();
    await waitFor(() =>
      expect(
        screen.getByText("No external MCP servers configured for this Agent."),
      ).toBeVisible(),
    );
    expect(deleteSpy).toHaveBeenCalledTimes(1);
  });
});
