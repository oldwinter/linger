import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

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
    expect(screen.getByText("Auth configured")).toBeVisible();
    // Plaintext secret is never rendered; only the redacted preview appears.
    expect(screen.queryByText(/ghp_super_secret_token_9999/)).toBeNull();
    expect(screen.getByText(/Authorization: Bear\*\*\*9999/)).toBeVisible();

    fireEvent.click(
      screen.getByRole("button", { name: "Remove github-tools" }),
    );
    await waitFor(() =>
      expect(
        screen.getByText("No external MCP servers configured for this Agent."),
      ).toBeVisible(),
    );
  });
});
