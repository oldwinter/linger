// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubTenantAgent } from "@/features/teamhub/teamhub-types";
import zhCN from "@/i18n/locales/zh-CN.json";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";
import { createTeamHubTestSeed } from "@/test/teamhub-seed";

import { AgentPackagePanel } from "./agent-package-panel";
import { AgentPackageTrialModal } from "./agent-package-trial-modal";
import { agentPackageMessages } from "./agent-package.messages";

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

  it("sends optional v1.1 blind-box tagline and demo_prompts when exporting", async () => {
    const runtime = createTestTeamHubRuntime();
    let capturedBody: Record<string, unknown> | null = null;

    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/agents", () => ({
        items: [sampleTenantAgent],
        page: { has_more: false },
      }))
      .on(
        "POST",
        "/v0/tenants/{tenantId}/agents/{agentId}/export-package",
        ({ body }) => {
          capturedBody = body as Record<string, unknown>;
          return new Response(new Uint8Array([80, 75, 3, 4]), {
            status: 200,
            headers: {
              "content-type": "application/zip",
              "content-disposition":
                'attachment; filename="release-guardian.linger-agent.zip"',
            },
          });
        },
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

    const summary = await screen.findByText(
      "Blind-box trial card (optional, v1.1)",
    );
    fireEvent.click(summary);
    fireEvent.change(screen.getByLabelText("One-line tagline"), {
      target: { value: "Calm release reviewer catching race bugs" },
    });
    fireEvent.change(screen.getByLabelText("Starter question 1"), {
      target: { value: "Review my rollout checklist." },
    });
    fireEvent.change(screen.getByLabelText("Starter question 2"), {
      target: { value: "What failure signals matter first?" },
    });

    fireEvent.click(
      screen.getByRole("button", { name: "Scan & Export .linger-agent.zip" }),
    );

    await waitFor(() => {
      expect(capturedBody).toEqual({
        include_memory: true,
        include_skills: true,
        include_schedules: true,
        include_mcp_servers: true,
        tagline: "Calm release reviewer catching race bugs",
        demo_prompts: [
          "Review my rollout checklist.",
          "What failure signals matter first?",
        ],
      });
    });

    queryClient.clear();
  });

  it("runs a 3-turn stateless blind-box sandbox trial, preserves drafts on 429, locks at 3/3, and imports on click", async () => {
    const runtime = createTestTeamHubRuntime();
    const onImported = vi.fn();
    let previewCalls = 0;
    let failNextWithRateLimit = true;
    let confirmedImportCalls = 0;

    const v11Manifest = {
      schema_version: "1.1",
      package_kind: "linger-agent",
      name: "Release Guardian",
      description: "Checks release readiness.",
      tagline: "Sharp launch partner with zero fluff",
      demo_prompts: [
        "Audit our Friday deploy plan",
        "Check rollback readiness",
        "Summarize top risk",
      ],
      has_memory: true,
      memory_files: ["MEMORY.md"],
      skills: ["release-audit"],
      schedules_count: 1,
      mcp_servers_count: 0,
    };

    runtime.server
      .on(
        "POST",
        "/v0/tenants/{tenantId}/agents/import-package",
        ({ query }) => {
          const dryRun = query.get("dry_run") === "true";
          if (!dryRun) {
            confirmedImportCalls += 1;
            return new Response(
              JSON.stringify({
                dry_run: false,
                blocked: false,
                manifest: v11Manifest,
                plan: {
                  comes: [],
                  stripped: [],
                  warnings: [],
                  required_connectors: [],
                },
                findings: [],
                imported_agent: {
                  actor_id: "actor-new",
                  name: "Release Guardian",
                  description: v11Manifest.description,
                  memory_imported: true,
                  skills_imported: 1,
                  schedules_imported: 1,
                  mcp_servers_imported: 0,
                },
              }),
              { status: 201, headers: { "content-type": "application/json" } },
            );
          }
          return {
            dry_run: true,
            blocked: false,
            manifest: v11Manifest,
            plan: {
              comes: [{ kind: "agent", name: "Release Guardian", detail: "" }],
              stripped: [],
              warnings: [],
              required_connectors: [],
            },
            findings: [],
          };
        },
      )
      .on(
        "POST",
        "/v0/tenants/{tenantId}/agents/package-preview-chat",
        ({ body }) => {
          const req = body as {
            archive_base64: string;
            messages: Array<{ role: "user" | "assistant"; content: string }>;
          };
          expect(req.archive_base64.length).toBeGreaterThan(0);
          if (failNextWithRateLimit) {
            failNextWithRateLimit = false;
            return teamHubErrorResponse(429, "RATE_LIMITED");
          }
          previewCalls += 1;
          const userTurns = req.messages.filter(
            (msg) => msg.role === "user",
          ).length;
          return {
            manifest_summary: v11Manifest,
            reply: `Sandbox reply #${userTurns}`,
            turn_index: userTurns,
            remaining_turns: Math.max(0, 3 - userTurns),
            max_turns: 3,
            sandbox_guarantees: [
              "zero_persistence",
              "zero_tools",
              "zero_personal_data",
            ],
          };
        },
      );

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
              workspaceGrantId: "wg-1",
              runtimeType: "claude-code",
              model: "sonnet",
            }}
            tenantId="tenant-northstar"
          />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const file = new File(
      [new Uint8Array([80, 75, 3, 4, 1, 2])],
      "release-guardian.linger-agent.zip",
      { type: "application/zip" },
    );
    fireEvent.change(screen.getByLabelText("Choose .linger-agent.zip file"), {
      target: { files: [file] },
    });
    fireEvent.click(screen.getByRole("button", { name: "Validate & Preview" }));

    const card = await screen.findByTestId("agent-package-blind-box-card");
    expect(card).toBeVisible();
    expect(
      screen.getByText("Sharp launch partner with zero fluff"),
    ).toBeVisible();

    // Open trial modal cleanly
    fireEvent.click(screen.getByTestId("agent-package-open-trial-button"));
    expect(
      await screen.findByTestId("agent-package-trial-modal"),
    ).toBeVisible();
    const guarantees = screen.getByTestId("agent-package-sandbox-guarantees");
    expect(guarantees).toHaveTextContent("No history saved");
    expect(guarantees).toHaveTextContent("No tools or MCP");
    expect(guarantees).toHaveTextContent("No personal data");

    // Turn 1 hits 429 -> keeps draft editable without consuming a turn
    fireEvent.click(screen.getByTestId("agent-package-trial-starter-0"));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "2 concurrent trials",
    );
    const input = screen.getByLabelText<HTMLTextAreaElement>("Trial message");
    expect(input).toHaveClass("text-sm");
    expect(input.value).toBe("Audit our Friday deploy plan");
    expect(
      screen.getByTestId("agent-package-trial-turn-counter"),
    ).toHaveTextContent("0 / 3 turns used");

    // Retry turn 1 -> succeeds and hides starter chips for subsequent turns
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(await screen.findByText("Sandbox reply #1")).toBeVisible();
    expect(screen.queryByTestId("agent-package-trial-starter-0")).toBeNull();
    expect(screen.queryByTestId("agent-package-trial-starter-1")).toBeNull();

    // Turn 2 via textarea input
    fireEvent.change(input, { target: { value: "Check rollback readiness" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(await screen.findByText("Sandbox reply #2")).toBeVisible();

    // Turn 3 via textarea input -> locks at 3/3
    fireEvent.change(input, { target: { value: "Summarize top risk" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(await screen.findByText("Sandbox reply #3")).toBeVisible();
    expect(
      screen.getByTestId("agent-package-trial-turn-counter"),
    ).toHaveTextContent("Trial complete (3 / 3)");
    expect(input).toBeDisabled();
    expect(previewCalls).toBe(3);

    // One-click Import this Agent closes modal and performs confirmed import
    fireEvent.click(screen.getByTestId("agent-package-trial-hire-button"));
    await waitFor(() => {
      expect(confirmedImportCalls).toBe(1);
    });
    expect(onImported).toHaveBeenCalledOnce();
    expect(screen.queryByTestId("agent-package-trial-modal")).toBeNull();

    queryClient.clear();
  });

  it("shows default starter chips for v1.0 archives, rejects oversized files before encoding, and shows an optimistic user bubble while trial reply is in-flight", async () => {
    const runtime = createTestTeamHubRuntime();
    const v10Manifest = {
      schema_version: "1.0",
      package_kind: "linger-agent",
      name: "Classic Concierge",
      description: "Legacy package without tagline or demo prompts.",
      has_memory: false,
      memory_files: [],
      skills: [],
      schedules_count: 0,
      mcp_servers_count: 0,
    };

    let releaseReply!: () => void;
    const replyGate = new Promise<void>((resolve) => {
      releaseReply = resolve;
    });

    runtime.server
      .on("POST", "/v0/tenants/{tenantId}/agents/import-package", () => ({
        dry_run: true,
        blocked: false,
        manifest: v10Manifest,
        plan: {
          comes: [{ kind: "agent", name: "Classic Concierge", detail: "" }],
          stripped: [],
          warnings: [],
          required_connectors: [],
        },
        findings: [],
      }))
      .on(
        "POST",
        "/v0/tenants/{tenantId}/agents/package-preview-chat",
        async () => {
          await replyGate;
          return {
            manifest_summary: v10Manifest,
            reply: "Classic concierge ready.",
            turn_index: 1,
            remaining_turns: 2,
            max_turns: 3,
            sandbox_guarantees: [
              "zero_persistence",
              "zero_tools",
              "zero_personal_data",
            ],
          };
        },
      );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    const { unmount } = render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <AgentPackagePanel
            mode="import"
            onBack={vi.fn()}
            onImported={vi.fn()}
            tenantId="tenant-northstar"
          />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const file = new File(
      [new Uint8Array([80, 75, 3, 4, 9, 9])],
      "classic.linger-agent.zip",
      { type: "application/zip" },
    );
    fireEvent.change(screen.getByLabelText("Choose .linger-agent.zip file"), {
      target: { files: [file] },
    });
    fireEvent.click(screen.getByRole("button", { name: "Validate & Preview" }));

    const card = await screen.findByTestId("agent-package-blind-box-card");
    expect(card).toHaveTextContent("Introduce how you work in two sentences.");

    // Clicking a default starter chip opens the trial modal and immediately shows the optimistic user bubble
    fireEvent.click(
      screen.getByRole("button", {
        name: "Introduce how you work in two sentences.",
      }),
    );
    expect(
      await screen.findByTestId("agent-package-trial-pending-user"),
    ).toHaveTextContent("Introduce how you work in two sentences.");
    expect(screen.queryByTestId("agent-package-trial-starter-0")).toBeNull();
    const trialModal = screen.getByTestId("agent-package-trial-modal");
    const busyStatus = within(trialModal).getByRole("status");
    expect(busyStatus).toHaveTextContent("Thinking…");
    expect(busyStatus.querySelector(".town-spinner")).not.toBeNull();

    releaseReply();
    expect(await screen.findByText("Classic concierge ready.")).toBeVisible();
    expect(screen.queryByTestId("agent-package-trial-pending-user")).toBeNull();

    // Oversized file.size (>18 MB decoded ceiling) is rejected before calling file.arrayBuffer()
    unmount();
    const oversizedFile = new File(
      [new Uint8Array([1, 2])],
      "huge.linger-agent.zip",
      {
        type: "application/zip",
      },
    );
    Object.defineProperty(oversizedFile, "size", { value: 20 * 1024 * 1024 });
    const arrayBufferSpy = vi.spyOn(oversizedFile, "arrayBuffer");
    render(
      <TeamHubRuntimeProvider runtime={runtime}>
        <AgentPackageTrialModal
          canImport={false}
          file={oversizedFile}
          initialManifest={v10Manifest}
          initialPrompt="Check archive size"
          onClose={vi.fn()}
          onConfirmImport={vi.fn()}
          tenantId="tenant-northstar"
        />
      </TeamHubRuntimeProvider>,
    );
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("exceeds the maximum size");
    expect(arrayBufferSpy).not.toHaveBeenCalled();

    queryClient.clear();
  });

  it("keeps complete zh-CN agentPackage translations with zero exclamation marks", () => {
    const zh = zhCN.agentPackage as Record<string, string>;
    for (const key of Object.keys(agentPackageMessages)) {
      expect(typeof zh[key]).toBe("string");
      expect(zh[key]!.length).toBeGreaterThan(0);
      expect(zh[key]).not.toMatch(/[!！]/u);
    }
  });
});
