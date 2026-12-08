import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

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
});
