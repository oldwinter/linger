// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubTenantAgent } from "@/features/teamhub/teamhub-types";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { createTeamHubTestSeed } from "@/test/teamhub-seed";

import { AgentPackagePanel } from "./agent-package-panel";

const defaultHuman = createTeamHubTestSeed().identity.actors[0]!;

const sampleTenantAgent: TeamHubTenantAgent = {
  actor: {
    id: "actor-agent-release",
    tenant_id: "tenant-northstar",
    kind: "agent",
    display_name: "Release Guardian",
    created_at: "2026-12-01T00:00:00Z",
  },
  agent_management_id: "agent-mgmt-release",
  agent_type: "general",
  description: "Checks release readiness.",
  configuration_revision: 1,
  instructions: "Check CI and summarize release status.",
  runtime: {
    model: "claude-sonnet-4-5",
    placement: {
      type: "local",
      computer_id: "comp-1",
      runtime_type: "claude",
      workspace_grant_id: "grant-1",
    },
  },
  skill_bindings: [],
  created_by: {
    id: defaultHuman.id,
    tenant_id: "tenant-northstar",
    kind: "human",
    display_name: defaultHuman.display_name,
  },
  created_at: "2026-12-01T00:00:00Z",
  updated_at: "2026-12-01T00:00:00Z",
  visibility_scope: "sponsor",
};

describe("AgentPackagePanel", () => {
  it("shows secret-scan blocked findings clearly when export returns 422 blocked", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/tenants/{tenantId}/agents", () => ({
      items: [sampleTenantAgent],
      page: { has_more: false },
    }));
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/agents/{agentId}/export-package",
      () =>
        new Response(
          JSON.stringify({
            blocked: true,
            code: "SECRET_SCAN_BLOCKED",
            message: "Export blocked: secrets detected.",
            findings: [
              {
                file: "SOUL.md",
                line: 7,
                column: 14,
                rule: "openai_api_key",
                severity: "critical",
                masked_location: "SOUL.md:7:14 [redacted 42 chars]",
              },
            ],
            stripped: [],
          }),
          {
            status: 422,
            headers: { "content-type": "application/json" },
          },
        ),
    );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <AgentPackagePanel
            mode="export"
            onBack={vi.fn()}
            tenantId="tenant-northstar"
          />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const exportBtn = await screen.findByRole("button", {
      name: "Scan & Export .linger-agent.zip",
    });
    fireEvent.click(exportBtn);

    const alert = await screen.findByTestId("agent-package-blocked-alert");
    expect(alert).toHaveTextContent("Export blocked by secret scanner");
    expect(alert).toHaveTextContent(
      "SOUL.md · line 7, col 14 · openai_api_key",
    );

    queryClient.clear();
  });

  it("downloads a verified .linger-agent.zip archive when export passes secret scan", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/tenants/{tenantId}/agents", () => ({
      items: [sampleTenantAgent],
      page: { has_more: false },
    }));
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/agents/{agentId}/export-package",
      () =>
        new Response(Uint8Array.from([0x50, 0x4b, 0x05, 0x06]), {
          status: 200,
          headers: {
            "content-type": "application/zip",
            "content-disposition":
              'attachment; filename="release-guardian.linger-agent.zip"',
          },
        }),
    );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <AgentPackagePanel
            mode="export"
            onBack={vi.fn()}
            tenantId="tenant-northstar"
          />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    fireEvent.click(
      await screen.findByRole("button", {
        name: "Scan & Export .linger-agent.zip",
      }),
    );

    const status = await screen.findByRole("status");
    expect(status).toHaveTextContent(
      "Exported release-guardian.linger-agent.zip safely",
    );
    queryClient.clear();
  });

  it("previews dry-run import plan and confirms import into a new General Agent", async () => {
    const runtime = createTestTeamHubRuntime();
    const calls: string[] = [];
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/agents/import-package",
      ({ query }) => {
        const dryRun = query.get("dry_run") === "true";
        calls.push(dryRun ? "dry_run" : "confirm");
        if (dryRun) {
          return {
            dry_run: true,
            blocked: false,
            manifest: {
              schema_version: "1.0",
              package_kind: "linger-agent",
              name: "Release Guardian",
              description: "Checks release readiness.",
              has_memory: true,
              memory_files: [],
              skills: ["release-check"],
              schedules_count: 1,
              mcp_servers_count: 1,
            },
            plan: {
              comes: [
                {
                  kind: "agent",
                  name: "Release Guardian",
                  detail: "Checks release readiness.",
                },
              ],
              stripped: [
                {
                  kind: "mcp_stdio",
                  name: "local-shell",
                  reason: "Stripped local stdio command MCP.",
                },
              ],
              warnings: ["1 schedule(s) will be imported disabled by default."],
              required_connectors: ["github"],
            },
            findings: [],
          };
        }
        return new Response(
          JSON.stringify({
            dry_run: false,
            blocked: false,
            manifest: {
              schema_version: "1.0",
              package_kind: "linger-agent",
              name: "Release Guardian",
              description: "Checks release readiness.",
              has_memory: true,
              memory_files: [],
              skills: ["release-check"],
              schedules_count: 1,
              mcp_servers_count: 1,
            },
            plan: {
              comes: [],
              stripped: [],
              warnings: [],
              required_connectors: ["github"],
            },
            findings: [],
            imported_agent: {
              actor_id: "actor-imported-1",
              name: "Release Guardian",
              description: "Checks release readiness.",
              memory_imported: true,
              skills_imported: 1,
              schedules_imported: 1,
              mcp_servers_imported: 1,
            },
          }),
          {
            status: 201,
            headers: { "content-type": "application/json" },
          },
        );
      },
    );

    const onImported = vi.fn();
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <AgentPackagePanel
            mode="import"
            onBack={vi.fn()}
            onImported={onImported}
            runtimeOverride={{
              computerId: "comp-1",
              workspaceGrantId: "grant-1",
              runtimeType: "claude",
              model: "claude-sonnet-4-5",
            }}
            tenantId="tenant-northstar"
          />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const fileInput = screen.getByLabelText("Choose .linger-agent.zip file");
    const fakeArchive = new File(
      [Uint8Array.from([0x50, 0x4b, 0x05, 0x06])],
      "release-guardian.linger-agent.zip",
      { type: "application/zip" },
    );
    fireEvent.change(fileInput, { target: { files: [fakeArchive] } });

    fireEvent.click(screen.getByRole("button", { name: "Validate & Preview" }));
    const plan = await screen.findByTestId("agent-package-import-plan");
    expect(plan).toHaveTextContent("Release Guardian");
    expect(plan).toHaveTextContent("Stripped local stdio command MCP.");
    expect(plan).toHaveTextContent("github");

    fireEvent.click(screen.getByRole("button", { name: "Confirm Import" }));
    const status = await screen.findByRole("status");
    expect(status).toHaveTextContent("Imported Release Guardian successfully");
    expect(onImported).toHaveBeenCalledOnce();
    expect(calls).toEqual(["dry_run", "confirm"]);

    queryClient.clear();
  });

  it("shows export load error with retry instead of false empty state", async () => {
    const runtime = createTestTeamHubRuntime();
    let failLoad = true;
    runtime.server.on("GET", "/v0/tenants/{tenantId}/agents", () => {
      if (failLoad) {
        return new Response(JSON.stringify({ message: "server error" }), {
          status: 500,
          headers: { "content-type": "application/json" },
        });
      }
      return {
        items: [sampleTenantAgent],
        page: { has_more: false },
      };
    });

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <AgentPackagePanel
            mode="export"
            onBack={vi.fn()}
            tenantId="tenant-northstar"
          />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(
      await screen.findByText("Could not load Agents for export."),
    ).toBeVisible();
    expect(
      screen.queryByText(/No Sponsor-owned Agents are available/i),
    ).toBeNull();

    failLoad = false;
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(
      await screen.findByRole("button", {
        name: "Scan & Export .linger-agent.zip",
      }),
    ).toBeVisible();

    queryClient.clear();
  });

  it("guards IME composition on name override Escape and clears on normal Escape", () => {
    const runtime = createTestTeamHubRuntime();
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const parentKeyDown = vi.fn();
    window.addEventListener("keydown", parentKeyDown);

    try {
      render(
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <AgentPackagePanel
              mode="import"
              onBack={vi.fn()}
              tenantId="tenant-northstar"
            />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>,
      );

      const input = screen.getByRole("textbox");
      fireEvent.change(input, { target: { value: "Custom Auditor" } });
      fireEvent.keyDown(input, { isComposing: true, key: "Escape" });
      expect(input).toHaveValue("Custom Auditor");

      parentKeyDown.mockClear();
      fireEvent.keyDown(input, { key: "Escape" });
      expect(input).toHaveValue("");
      expect(parentKeyDown).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener("keydown", parentKeyDown);
      queryClient.clear();
    }
  });
});
