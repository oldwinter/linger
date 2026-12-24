// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { DataMigrationSettingsPage } from "@/features/settings/data-migration-settings-page";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubTenantAgent } from "@/features/teamhub/teamhub-types";
import { createTeamHubTestSeed } from "@/test/teamhub-seed";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { resolveDraftForComputer } from "./agent-package-runtime-selector";

const defaultHuman = createTeamHubTestSeed().identity.actors[0]!;

const sampleAnotherMe: TeamHubTenantAgent = {
  actor: {
    id: "actor-another-me",
    tenant_id: "tenant-northstar",
    kind: "agent",
    display_name: "Another Me",
    created_at: "2026-12-01T00:00:00Z",
  },
  agent_management_id: "agent-mgmt-another-me",
  agent_type: "anotherme",
  description: "Personal delegate.",
  configuration_revision: 1,
  instructions: "Represent the sponsor carefully.",
  runtime: {
    model: "gpt-5.4",
    placement: {
      type: "local",
      computer_id: "comp-1",
      runtime_type: "codex",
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

const sampleReleaseAgent: TeamHubTenantAgent = {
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

function RouteSearch() {
  return (
    <span hidden data-testid="route-search">
      {useLocation().search}
    </span>
  );
}

function renderMigrationPage(
  runtime: ReturnType<typeof createTestTeamHubRuntime>,
  initialPath = "/t/tenant-northstar/settings/data",
) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return {
    queryClient,
    ...render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter initialEntries={[initialPath]}>
            <RouteSearch />
            <Routes>
              <Route
                element={<DataMigrationSettingsPage />}
                path="/t/:tenantId/settings/data"
              />
              <Route
                element={<div data-testid="chat-room-route">Chat Room</div>}
                path="/t/:tenantId/rooms/:roomId/chat"
              />
              <Route
                element={<div data-testid="computers-route">Computers</div>}
                path="/t/:tenantId/settings/computers"
              />
            </Routes>
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    ),
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("Data & Migration view selection (#2069)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("keeps a single current page across focus, repeat presses and route changes on macOS Desktop", async () => {
    vi.stubGlobal("lingerDesktop", { platform: "darwin" });
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/tenants/{tenantId}/agents", () => ({
      items: [sampleReleaseAgent],
    }));
    const { queryClient } = renderMigrationPage(
      runtime,
      "/t/tenant-northstar/settings/data?agentId=actor-release&keep=1",
    );
    expect(
      await screen.findByTestId("agent-package-export-view"),
    ).toBeVisible();
    const group = within(
      screen.getByRole("group", { name: "Data & Migration" }),
    );
    const showExport = group.getByRole("button", {
      name: "Export",
      current: "page",
    });
    const showImport = group.getByRole("button", {
      name: "Import",
      current: false,
    });
    expect(screen.queryByRole("tab")).toBeNull();
    for (const button of [showExport, showImport]) {
      expect(button).not.toHaveAttribute("aria-selected");
      expect(button).not.toHaveAttribute("aria-pressed");
    }

    fireEvent.click(showExport);
    expect(screen.getByTestId("route-search").textContent).toBe(
      "?agentId=actor-release&keep=1",
    );
    showImport.focus();
    expect(showExport).toHaveAttribute("aria-current", "page");
    fireEvent.click(showImport);
    expect(screen.getByTestId("route-search").textContent).toBe(
      "?keep=1&tab=import",
    );
    const view = screen.getByTestId("agent-package-import-view");
    fireEvent.click(showImport);
    expect(showImport).toHaveFocus();
    expect(showImport).toHaveAttribute("aria-current", "page");
    expect(showExport).not.toHaveAttribute("aria-current");
    expect(screen.getByTestId("agent-package-import-view")).toBe(view);
    expect(view).toBeVisible();

    fireEvent.click(showExport);
    expect(showExport).toHaveAttribute("aria-current", "page");
    expect(showImport).not.toHaveAttribute("aria-current");
    expect(
      await screen.findByTestId("agent-package-export-view"),
    ).toBeVisible();
    expect(
      runtime.server.requests.every((request) => request.method === "GET"),
    ).toBe(true);
    queryClient.clear();
  });

  it("marks the Import deep link as current on macOS Desktop", () => {
    vi.stubGlobal("lingerDesktop", { platform: "darwin" });
    const { queryClient } = renderMigrationPage(
      createTestTeamHubRuntime(),
      "/t/tenant-northstar/settings/data?tab=import",
    );
    const group = within(
      screen.getByRole("group", { name: "Data & Migration" }),
    );
    expect(
      group.getByRole("button", { name: "Import", current: "page" }),
    ).toBeVisible();
    expect(group.getByRole("button", { name: "Export" })).not.toHaveAttribute(
      "aria-current",
    );
    expect(screen.getByTestId("agent-package-import-view")).toBeVisible();
    queryClient.clear();
  });

  it.each([undefined, "win32", "linux"])(
    "keeps the Import deep link selected in the tab list on %s",
    (platform) => {
      if (platform) vi.stubGlobal("lingerDesktop", { platform });
      const { queryClient } = renderMigrationPage(
        createTestTeamHubRuntime(),
        "/t/tenant-northstar/settings/data?tab=import",
      );
      const tabs = within(
        screen.getByRole("tablist", { name: "Data & Migration" }),
      );
      for (const tab of tabs.getAllByRole("tab")) {
        expect(tab).not.toHaveAttribute("aria-pressed");
        expect(tab).not.toHaveAttribute("aria-current");
      }
      expect(
        tabs.getByRole("tab", { name: "Import", selected: true }),
      ).toBeVisible();
      expect(
        tabs.getByRole("tab", { name: "Export", selected: false }),
      ).toBeVisible();
      queryClient.clear();
    },
  );
});

describe("AgentPackage cross-device migration regressions (#1074)", () => {
  it("allows importing a 0-Agent workspace-only bundle without injecting a phantom needs_setup Agent", async () => {
    const runtime = createTestTeamHubRuntime();
    let confirmedCalls = 0;

    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/agents/import-package",
      ({ query }) => {
        const dryRun = query.get("dry_run") === "true";
        if (!dryRun) confirmedCalls += 1;
        return new Response(
          JSON.stringify({
            dry_run: dryRun,
            blocked: false,
            encrypted: false,
            package_kind: "linger-agent-bundle",
            schema_version: "2.0",
            manifest: {
              schema_version: "2.0",
              package_kind: "linger-agent-bundle",
              name: "Workspace Backup",
              description:
                "Linger workspace settings and personal profile bundle",
              has_memory: false,
              memory_files: [],
              skills: [],
              schedules_count: 0,
              mcp_servers_count: 0,
            },
            plan: {
              comes: [],
              stripped: [],
              warnings: [],
              required_connectors: [],
            },
            findings: [],
            available_computers: [],
            agents: [],
            workspace_preview: {
              has_personal_profile: true,
              has_user_memory: true,
              has_my_rules: true,
              my_rules_count: 2,
              has_account_profile: true,
              has_voice_settings: false,
              system_model_routes_count: 0,
              has_privacy_router: false,
              has_client_preferences: true,
              shared_mcps_count: 0,
            },
            ...(dryRun
              ? {}
              : {
                  workspace_import: {
                    personal_profile_action: "merged",
                    user_memory_action: "merged",
                    my_rules_action: "merged",
                    account_profile_action: "merged",
                    shared_mcps_imported: 0,
                  },
                  post_import_checklist: [],
                }),
          }),
          {
            status: dryRun ? 200 : 201,
            headers: { "content-type": "application/json" },
          },
        );
      },
    );

    const { queryClient } = renderMigrationPage(
      runtime,
      "/t/tenant-northstar/settings/data?tab=import",
    );

    const zipFile = new File(
      [new Uint8Array([80, 75, 3, 4])],
      "workspace-only.linger-agent.zip",
      { type: "application/zip" },
    );
    fireEvent.change(screen.getByTestId("agent-package-file-input"), {
      target: { files: [zipFile] },
    });

    const plan = await screen.findByTestId("agent-package-import-plan");
    expect(plan).toHaveTextContent("Migration bundle");
    expect(
      screen.queryByTestId("import-agent-card-workspace-backup"),
    ).toBeNull();
    expect(screen.queryByTestId("agent-package-needs-setup-banner")).toBeNull();
    expect(
      screen.getByTestId("agent-package-workspace-preview"),
    ).toHaveTextContent("My Rules (2)");

    const confirmBtn = screen.getByTestId(
      "agent-package-confirm-import-button",
    );
    expect(confirmBtn).toBeEnabled();

    fireEvent.click(confirmBtn);
    expect(
      await screen.findByTestId("agent-package-import-complete"),
    ).toBeVisible();
    expect(confirmedCalls).toBe(1);

    queryClient.clear();
  });

  it("exempts conflicting merge_into_another_me and overwrite from ready-runtime blocking when no target computer is ready", async () => {
    const runtime = createTestTeamHubRuntime();
    let confirmedCalls = 0;

    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/agents/import-package",
      ({ query }) => {
        const dryRun = query.get("dry_run") === "true";
        if (!dryRun) confirmedCalls += 1;
        return new Response(
          JSON.stringify({
            dry_run: dryRun,
            blocked: false,
            encrypted: false,
            package_kind: "linger-agent-bundle",
            schema_version: "2.0",
            manifest: {
              schema_version: "2.0",
              package_kind: "linger-agent-bundle",
              name: "Offline Recovery Bundle",
              description: "2 existing agents",
              has_memory: true,
              memory_files: [],
              skills: [],
              schedules_count: 0,
              mcp_servers_count: 0,
            },
            plan: {
              comes: [],
              stripped: [],
              warnings: [],
              required_connectors: [],
            },
            findings: [],
            available_computers: [],
            agents: [
              {
                slug: "another-me",
                agent_type: "anotherme",
                conflict_detected: true,
                existing_actor_id: "actor-existing-am",
                existing_agent_name: "Another Me",
                effective_conflict_policy: "merge_into_another_me",
                runtime_resolution: {
                  status: "needs_setup",
                  match_kind: "needs_setup",
                  reason: "No online computer with a ready runtime found.",
                },
                manifest: {
                  schema_version: "2.0",
                  package_kind: "linger-agent",
                  name: "Another Me",
                  description: "Personal delegate",
                  agent_type: "anotherme",
                  has_memory: true,
                  memory_files: [],
                  skills: [],
                  schedules_count: 0,
                  mcp_servers_count: 0,
                },
                plan: {
                  comes: [],
                  stripped: [],
                  warnings: [],
                  required_connectors: [],
                },
                ...(dryRun
                  ? {}
                  : {
                      imported_agent: {
                        actor_id: "actor-existing-am",
                        name: "Another Me",
                        description: "Personal delegate",
                        agent_type: "anotherme",
                        action: "merged",
                        direct_room_id: "room-another-me",
                        memory_imported: true,
                        skills_imported: 0,
                        skills_reused: 0,
                        schedules_imported: 0,
                        mcp_servers_imported: 0,
                      },
                    }),
              },
              {
                slug: "release-guardian",
                agent_type: "general",
                conflict_detected: true,
                existing_actor_id: "actor-existing-release",
                existing_agent_name: "Release Guardian",
                effective_conflict_policy: "overwrite",
                runtime_resolution: {
                  status: "needs_setup",
                  match_kind: "needs_setup",
                  reason: "No online computer with a ready runtime found.",
                },
                manifest: {
                  schema_version: "2.0",
                  package_kind: "linger-agent",
                  name: "Release Guardian",
                  description: "Release auditor",
                  agent_type: "general",
                  has_memory: true,
                  memory_files: [],
                  skills: [],
                  schedules_count: 0,
                  mcp_servers_count: 0,
                },
                plan: {
                  comes: [],
                  stripped: [],
                  warnings: [],
                  required_connectors: [],
                },
                ...(dryRun
                  ? {}
                  : {
                      imported_agent: {
                        actor_id: "actor-existing-release",
                        name: "Release Guardian",
                        description: "Release auditor",
                        agent_type: "general",
                        action: "overwritten",
                        direct_room_id: "room-release-direct",
                        memory_imported: true,
                        skills_imported: 0,
                        skills_reused: 0,
                        schedules_imported: 0,
                        mcp_servers_imported: 0,
                      },
                    }),
              },
            ],
          }),
          {
            status: dryRun ? 200 : 201,
            headers: { "content-type": "application/json" },
          },
        );
      },
    );

    const { queryClient } = renderMigrationPage(
      runtime,
      "/t/tenant-northstar/settings/data?tab=import",
    );

    const zipFile = new File(
      [new Uint8Array([80, 75, 3, 4])],
      "offline-merge.linger-agent.zip",
      { type: "application/zip" },
    );
    fireEvent.change(screen.getByTestId("agent-package-file-input"), {
      target: { files: [zipFile] },
    });

    await screen.findByTestId("agent-package-import-plan");
    expect(screen.queryByTestId("agent-package-needs-setup-banner")).toBeNull();
    const confirmBtn = screen.getByTestId(
      "agent-package-confirm-import-button",
    );
    expect(confirmBtn).toBeEnabled();

    // Switching the conflicting general agent to a brand-new name removes the conflict and re-engages needs_setup gating.
    const nameInput = screen.getByPlaceholderText("Keep package name");
    fireEvent.change(nameInput, { target: { value: "Brand New Clone" } });
    expect(
      screen.getByTestId("agent-package-needs-setup-banner"),
    ).toBeVisible();
    expect(confirmBtn).toBeDisabled();

    // Clearing the rename restores the overwrite conflict exemption and allows confirmed import.
    fireEvent.change(nameInput, { target: { value: "" } });
    expect(confirmBtn).toBeEnabled();

    fireEvent.click(confirmBtn);
    expect(
      await screen.findByTestId("agent-package-import-complete"),
    ).toBeVisible();
    expect(confirmedCalls).toBe(1);

    queryClient.clear();
  });

  it("includes an admin-provisioned Another Me belonging to the signed-in human in exportableAgents while excluding others", async () => {
    const runtime = createTestTeamHubRuntime();
    const provisionedAnotherMe: TeamHubTenantAgent = {
      ...sampleAnotherMe,
      actor: {
        ...sampleAnotherMe.actor,
        id: "actor-provisioned-am",
        display_name: "Provisioned Another Me",
      },
      created_by: {
        id: "actor-tenant-admin",
        tenant_id: "tenant-northstar",
        kind: "human",
        display_name: "Workspace Admin",
      },
    };
    const otherUsersAnotherMe: TeamHubTenantAgent = {
      ...sampleAnotherMe,
      actor: {
        ...sampleAnotherMe.actor,
        id: "actor-someone-elses-am",
        display_name: "Colleague Another Me",
      },
      created_by: {
        id: "actor-colleague",
        tenant_id: "tenant-northstar",
        kind: "human",
        display_name: "Colleague",
      },
    };

    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/agents", () => ({
        items: [provisionedAnotherMe, otherUsersAnotherMe, sampleReleaseAgent],
        page: { has_more: false },
      }))
      .on("GET", "/v0/tenants/{tenantId}/another-me", () => ({
        agent_actor_id: "actor-provisioned-am",
        room_id: "room-another-me",
      }))
      .on("GET", "/v0/tenants/{tenantId}/routines", () => ({
        items: [],
        page: { has_more: false },
      }));

    const { queryClient } = renderMigrationPage(runtime);

    expect(
      await screen.findByTestId("export-agent-row-actor-provisioned-am"),
    ).toBeVisible();
    expect(
      screen.getByTestId("export-agent-row-actor-agent-release"),
    ).toBeVisible();
    expect(
      screen.queryByTestId("export-agent-row-actor-someone-elses-am"),
    ).toBeNull();

    queryClient.clear();
  });

  it("submits custom target runtime overrides on single-agent overwrite import", async () => {
    const runtime = createTestTeamHubRuntime();
    let currentFormFields: Record<string, string> = {};
    vi.spyOn(FormData.prototype, "set").mockImplementation(function (
      this: FormData,
      key: string,
      value: string | Blob,
      fileName?: string,
    ) {
      currentFormFields[key] =
        typeof value === "string"
          ? value
          : (fileName ?? (value instanceof File ? value.name : "blob"));
      return undefined;
    });

    const recordedCalls: Array<{
      dryRun: boolean;
      fields: Record<string, string>;
    }> = [];

    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/agents/import-package",
      ({ query }) => {
        const dryRun = query.get("dry_run") === "true";
        const fields = currentFormFields;
        currentFormFields = {};
        recordedCalls.push({ dryRun, fields });
        return new Response(
          JSON.stringify({
            dry_run: dryRun,
            blocked: false,
            encrypted: false,
            package_kind: "linger-agent",
            schema_version: "2.0",
            manifest: {
              schema_version: "2.0",
              package_kind: "linger-agent",
              name: "Release Guardian",
              description: "Release auditor",
              agent_type: "general",
              has_memory: false,
              memory_files: [],
              skills: [],
              schedules_count: 0,
              mcp_servers_count: 0,
            },
            plan: {
              comes: [],
              stripped: [],
              warnings: [],
              required_connectors: [],
            },
            findings: [],
            available_computers: [
              {
                computer_id: "comp-linux",
                display_name: "Linux Build Node",
                status: "online",
                workspace_grants: [
                  {
                    grant_id: "wg-linux",
                    label: "Linux WS",
                    mode: "workspace-write",
                  },
                ],
                runtimes: [
                  {
                    type: "codex",
                    status: "ready",
                    default_model: "openai/gpt-5.4",
                    models: ["openai/gpt-5.4"],
                  },
                ],
              },
            ],
            agents: [
              {
                slug: "release-guardian",
                agent_type: "general",
                conflict_detected: true,
                existing_actor_id: "actor-existing-release",
                existing_agent_name: "Release Guardian",
                effective_conflict_policy: "overwrite",
                runtime_resolution: {
                  status: "needs_setup",
                  match_kind: "needs_setup",
                },
                manifest: {
                  schema_version: "2.0",
                  package_kind: "linger-agent",
                  name: "Release Guardian",
                  description: "Release auditor",
                  agent_type: "general",
                  has_memory: false,
                  memory_files: [],
                  skills: [],
                  schedules_count: 0,
                  mcp_servers_count: 0,
                },
                plan: {
                  comes: [],
                  stripped: [],
                  warnings: [],
                  required_connectors: [],
                },
                ...(dryRun
                  ? {}
                  : {
                      imported_agent: {
                        actor_id: "actor-existing-release",
                        name: "Release Guardian",
                        description: "Release auditor",
                        agent_type: "general",
                        action: "overwritten",
                        direct_room_id: "room-release-direct",
                        memory_imported: false,
                        skills_imported: 0,
                        skills_reused: 0,
                        schedules_imported: 0,
                        mcp_servers_imported: 0,
                      },
                    }),
              },
            ],
          }),
          {
            status: dryRun ? 200 : 201,
            headers: { "content-type": "application/json" },
          },
        );
      },
    );

    const { queryClient } = renderMigrationPage(
      runtime,
      "/t/tenant-northstar/settings/data?tab=import",
    );

    const zipFile = new File(
      [new Uint8Array([80, 75, 3, 4])],
      "release-guardian.linger-agent.zip",
      { type: "application/zip" },
    );
    fireEvent.change(screen.getByTestId("agent-package-file-input"), {
      target: { files: [zipFile] },
    });

    const card = await screen.findByTestId(
      "import-agent-card-release-guardian",
    );
    const customToggle = card.querySelector<HTMLInputElement>(
      'input[type="checkbox"]',
    );
    expect(customToggle).not.toBeNull();
    fireEvent.click(customToggle!);
    expect(
      screen.getByTestId("inline-runtime-selector-release-guardian"),
    ).toBeVisible();

    const confirmBtn = screen.getByTestId(
      "agent-package-confirm-import-button",
    );
    expect(confirmBtn).toBeEnabled();
    fireEvent.click(confirmBtn);

    expect(
      await screen.findByTestId("agent-package-import-complete"),
    ).toBeVisible();
    expect(recordedCalls).toHaveLength(2);
    expect(recordedCalls[1]?.dryRun).toBe(false);
    expect(recordedCalls[1]?.fields).toMatchObject({
      conflict_policy: "overwrite",
      computer_id: "comp-linux",
      workspace_grant_id: "wg-linux",
      runtime_type: "codex",
      model: "openai/gpt-5.4",
    });

    queryClient.clear();
  });
});

describe("AgentPackage shared MCP opt-out & re-check computer runtime hydration (#1203)", () => {
  it("hydrates runtime drafts after Re-check computers and enables Confirm Import both with and without global runtime override", async () => {
    const runtime = createTestTeamHubRuntime();
    let currentFormFields: Record<string, string> = {};
    vi.spyOn(FormData.prototype, "set").mockImplementation(function (
      this: FormData,
      key: string,
      value: string | Blob,
      fileName?: string,
    ) {
      currentFormFields[key] =
        typeof value === "string"
          ? value
          : (fileName ?? (value instanceof File ? value.name : "blob"));
      return undefined;
    });

    const recordedCalls: Array<{
      dryRun: boolean;
      fields: Record<string, string>;
    }> = [];
    let dryRunCount = 0;

    const onlineComputer = {
      computer_id: "comp-mbp-m4",
      display_name: "MacBook Pro M4",
      status: "online",
      workspace_grants: [
        {
          grant_id: "wg-mbp",
          label: "Workspace",
          mode: "workspace-write",
        },
      ],
      runtimes: [
        {
          type: "claude",
          status: "ready",
          default_model: "claude-sonnet-4-5",
          models: ["claude-sonnet-4-5"],
        },
      ],
    };

    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/agents/import-package",
      ({ query }) => {
        const dryRun = query.get("dry_run") === "true";
        const fields = currentFormFields;
        currentFormFields = {};
        recordedCalls.push({ dryRun, fields });
        if (dryRun) {
          dryRunCount += 1;
        }
        const computerOnline = !dryRun || dryRunCount >= 2;
        return new Response(
          JSON.stringify({
            dry_run: dryRun,
            blocked: false,
            encrypted: false,
            package_kind: "linger-agent",
            schema_version: "2.0",
            manifest: {
              schema_version: "2.0",
              package_kind: "linger-agent",
              name: "Solo Analyst",
              description: "Needs an online computer.",
              agent_type: "general",
              has_memory: false,
              memory_files: [],
              skills: [],
              schedules_count: 0,
              mcp_servers_count: 0,
            },
            plan: {
              comes: [],
              stripped: [],
              warnings: [],
              required_connectors: [],
            },
            findings: [],
            available_computers: computerOnline ? [onlineComputer] : [],
            agents: [
              {
                slug: "solo-analyst",
                agent_type: "general",
                conflict_detected: false,
                effective_conflict_policy: "rename",
                runtime_resolution: computerOnline
                  ? {
                      status: "resolved",
                      match_kind: "exact",
                      computer_id: "comp-mbp-m4",
                      computer_display_name: "MacBook Pro M4",
                      workspace_grant_id: "wg-mbp",
                      runtime_type: "claude",
                      model: "claude-sonnet-4-5",
                    }
                  : {
                      status: "needs_setup",
                      match_kind: "needs_setup",
                      reason:
                        "No online local computer with a ready runtime found.",
                    },
                manifest: {
                  schema_version: "2.0",
                  package_kind: "linger-agent",
                  name: "Solo Analyst",
                  description: "Needs an online computer.",
                  agent_type: "general",
                  has_memory: false,
                  memory_files: [],
                  skills: [],
                  schedules_count: 0,
                  mcp_servers_count: 0,
                },
                plan: {
                  comes: [],
                  stripped: [],
                  warnings: [],
                  required_connectors: [],
                },
                ...(dryRun
                  ? {}
                  : {
                      imported_agent: {
                        actor_id: "actor-solo-analyst",
                        name: fields.name || "Solo Analyst",
                        description: "Needs an online computer.",
                        agent_type: "general",
                        action: "created",
                        direct_room_id: "room-solo-analyst",
                        memory_imported: false,
                        skills_imported: 0,
                        skills_reused: 0,
                        schedules_imported: 0,
                        mcp_servers_imported: 0,
                      },
                    }),
              },
            ],
          }),
          {
            status: dryRun ? 200 : 201,
            headers: { "content-type": "application/json" },
          },
        );
      },
    );

    const { queryClient } = renderMigrationPage(
      runtime,
      "/t/tenant-northstar/settings/data?tab=import",
    );

    const zipFile = new File(
      [new Uint8Array([80, 75, 3, 4])],
      "solo-analyst.linger-agent.zip",
      { type: "application/zip" },
    );
    fireEvent.change(screen.getByTestId("agent-package-file-input"), {
      target: { files: [zipFile] },
    });

    // 1. Initial dry-run with 0 online computers shows needs-setup banner and disables Confirm Import.
    expect(
      await screen.findByTestId("agent-package-needs-setup-banner"),
    ).toBeVisible();
    const confirmBtn = screen.getByTestId(
      "agent-package-confirm-import-button",
    );
    expect(confirmBtn).toBeDisabled();

    // User edits display name before re-checking computers; preserveDrafts must retain it.
    const nameInput = screen.getByPlaceholderText("Keep package name");
    fireEvent.change(nameInput, { target: { value: "Recovered Analyst" } });

    // 2. Computer comes online and user clicks Re-check computers (preserveDrafts = true).
    fireEvent.click(screen.getByRole("button", { name: "Re-check computers" }));

    const globalToggle = await screen.findByTestId(
      "import-global-runtime-toggle",
    );
    expect(screen.queryByTestId("agent-package-needs-setup-banner")).toBeNull();
    expect(nameInput).toHaveValue("Recovered Analyst");

    // Confirm Import is enabled even before toggling global runtime override.
    expect(confirmBtn).not.toBeDisabled();

    // 3. Toggling global runtime override ON must hydrate globalRuntimeOverride and keep Confirm Import enabled.
    fireEvent.click(globalToggle);
    const selector = screen.getByTestId("inline-runtime-selector-global");
    expect(selector).toBeVisible();
    expect(selector).toHaveTextContent("MacBook Pro M4");
    expect(selector).toHaveTextContent("Claude Code");
    expect(confirmBtn).not.toBeDisabled();

    // 4. Confirm Import submits valid computer_id, workspace_grant_id, runtime_type, and model.
    fireEvent.click(confirmBtn);
    expect(
      await screen.findByTestId("agent-package-import-complete"),
    ).toBeVisible();

    expect(recordedCalls).toHaveLength(3);
    expect(recordedCalls[2]?.dryRun).toBe(false);
    expect(recordedCalls[2]?.fields).toMatchObject({
      name: "Recovered Analyst",
      computer_id: "comp-mbp-m4",
      workspace_grant_id: "wg-mbp",
      runtime_type: "claude",
      model: "claude-sonnet-4-5",
    });

    queryClient.clear();
  });

  it("enables Confirm Import when global or per-agent runtime override is toggled ON after Re-check computers returns a ready computer for a needs_setup agent", async () => {
    const runtime = createTestTeamHubRuntime();
    let currentFormFields: Record<string, string> = {};
    vi.spyOn(FormData.prototype, "set").mockImplementation(function (
      this: FormData,
      key: string,
      value: string | Blob,
      fileName?: string,
    ) {
      currentFormFields[key] =
        typeof value === "string"
          ? value
          : (fileName ?? (value instanceof File ? value.name : "blob"));
      return undefined;
    });

    const recordedCalls: Array<{
      dryRun: boolean;
      fields: Record<string, string>;
    }> = [];
    let dryRunCount = 0;

    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/agents/import-package",
      ({ query }) => {
        const dryRun = query.get("dry_run") === "true";
        const fields = currentFormFields;
        currentFormFields = {};
        recordedCalls.push({ dryRun, fields });
        if (dryRun) dryRunCount += 1;
        const hasComputer = !dryRun || dryRunCount >= 2;

        return new Response(
          JSON.stringify({
            dry_run: dryRun,
            blocked: false,
            encrypted: false,
            package_kind: "linger-agent",
            schema_version: "2.0",
            manifest: {
              schema_version: "2.0",
              package_kind: "linger-agent",
              name: "Manual Override Bot",
              description: "Requires explicit selection after re-check.",
              agent_type: "general",
              has_memory: false,
              memory_files: [],
              skills: [],
              schedules_count: 0,
              mcp_servers_count: 0,
            },
            plan: {
              comes: [],
              stripped: [],
              warnings: [],
              required_connectors: [],
            },
            findings: [],
            available_computers: hasComputer
              ? [
                  {
                    computer_id: "comp-mbp-m4",
                    display_name: "MacBook Pro M4",
                    status: "online",
                    workspace_grants: [
                      {
                        grant_id: "wg-mbp",
                        label: "Workspace",
                        mode: "workspace-write",
                      },
                    ],
                    runtimes: [
                      {
                        type: "claude",
                        status: "ready",
                        default_model: "",
                        models: ["claude-sonnet-4-5"],
                      },
                    ],
                  },
                ]
              : [],
            agents: [
              {
                slug: "manual-override-bot",
                agent_type: "general",
                conflict_detected: false,
                effective_conflict_policy: "rename",
                runtime_resolution: {
                  status: "needs_setup",
                  match_kind: "needs_setup",
                  reason: "Choose target computer and runtime.",
                },
                manifest: {
                  schema_version: "2.0",
                  package_kind: "linger-agent",
                  name: "Manual Override Bot",
                  description: "Requires explicit selection after re-check.",
                  agent_type: "general",
                  has_memory: false,
                  memory_files: [],
                  skills: [],
                  schedules_count: 0,
                  mcp_servers_count: 0,
                },
                plan: {
                  comes: [],
                  stripped: [],
                  warnings: [],
                  required_connectors: [],
                },
                ...(dryRun
                  ? {}
                  : {
                      imported_agent: {
                        actor_id: "actor-manual-override",
                        name: "Manual Override Bot",
                        description:
                          "Requires explicit selection after re-check.",
                        agent_type: "general",
                        action: "created",
                        direct_room_id: "room-manual-override",
                        memory_imported: false,
                        skills_imported: 0,
                        skills_reused: 0,
                        schedules_imported: 0,
                        mcp_servers_imported: 0,
                      },
                    }),
              },
            ],
          }),
          {
            status: dryRun ? 200 : 201,
            headers: { "content-type": "application/json" },
          },
        );
      },
    );

    const { queryClient } = renderMigrationPage(
      runtime,
      "/t/tenant-northstar/settings/data?tab=import",
    );

    const zipFile = new File(
      [new Uint8Array([80, 75, 3, 4])],
      "manual-override.linger-agent.zip",
      { type: "application/zip" },
    );
    fireEvent.change(screen.getByTestId("agent-package-file-input"), {
      target: { files: [zipFile] },
    });

    await screen.findByTestId("agent-package-needs-setup-banner");
    const confirmBtn = screen.getByTestId(
      "agent-package-confirm-import-button",
    );
    expect(confirmBtn).toBeDisabled();

    fireEvent.click(screen.getByRole("button", { name: "Re-check computers" }));
    const globalToggle = await screen.findByTestId(
      "import-global-runtime-toggle",
    );

    // Toggling global runtime override ON hydrates default online computer/runtime and enables Confirm Import.
    fireEvent.click(globalToggle);
    expect(confirmBtn).not.toBeDisabled();

    // Toggling global runtime override OFF and using per-agent custom runtime also hydrates draft.runtime.
    fireEvent.click(globalToggle);
    expect(confirmBtn).toBeDisabled();

    const card = screen.getByTestId("import-agent-card-manual-override-bot");
    const perAgentToggle = card.querySelector<HTMLInputElement>(
      'input[type="checkbox"]',
    );
    expect(perAgentToggle).not.toBeNull();
    fireEvent.click(perAgentToggle!);
    expect(confirmBtn).not.toBeDisabled();

    fireEvent.click(confirmBtn);
    expect(
      await screen.findByTestId("agent-package-import-complete"),
    ).toBeVisible();
    expect(recordedCalls[2]?.fields).toMatchObject({
      computer_id: "comp-mbp-m4",
      workspace_grant_id: "wg-mbp",
      runtime_type: "claude",
      model: "claude-sonnet-4-5",
    });

    queryClient.clear();
  });

  it("lets 0-Agent workspace bundles opt out of Shared MCPs via Account global settings checkbox", async () => {
    const runtime = createTestTeamHubRuntime();
    let currentFormFields: Record<string, string> = {};
    vi.spyOn(FormData.prototype, "set").mockImplementation(function (
      this: FormData,
      key: string,
      value: string | Blob,
      fileName?: string,
    ) {
      currentFormFields[key] =
        typeof value === "string"
          ? value
          : (fileName ?? (value instanceof File ? value.name : "blob"));
      return undefined;
    });

    const recordedCalls: Array<{
      dryRun: boolean;
      fields: Record<string, string>;
    }> = [];

    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/agents/import-package",
      ({ query }) => {
        const dryRun = query.get("dry_run") === "true";
        const fields = currentFormFields;
        currentFormFields = {};
        recordedCalls.push({ dryRun, fields });
        return new Response(
          JSON.stringify({
            dry_run: dryRun,
            blocked: false,
            encrypted: false,
            package_kind: "linger-agent-bundle",
            schema_version: "2.0",
            manifest: {
              schema_version: "2.0",
              package_kind: "linger-agent-bundle",
              name: "Workspace Backup",
              description: "Workspace settings and shared MCP bundle",
              has_memory: false,
              memory_files: [],
              skills: [],
              schedules_count: 0,
              mcp_servers_count: 0,
            },
            plan: {
              comes: [],
              stripped: [],
              warnings: [],
              required_connectors: [],
            },
            findings: [],
            available_computers: [],
            agents: [],
            workspace_preview: {
              has_personal_profile: false,
              has_user_memory: false,
              has_my_rules: true,
              my_rules_count: 1,
              has_account_profile: false,
              has_voice_settings: false,
              system_model_routes_count: 0,
              has_privacy_router: false,
              has_client_preferences: false,
              shared_mcps_count: 2,
            },
            ...(dryRun
              ? {}
              : {
                  workspace_import: {
                    my_rules_action: "merged",
                    shared_mcps_imported: 0,
                  },
                  post_import_checklist: [],
                }),
          }),
          {
            status: dryRun ? 200 : 201,
            headers: { "content-type": "application/json" },
          },
        );
      },
    );

    const { queryClient } = renderMigrationPage(
      runtime,
      "/t/tenant-northstar/settings/data?tab=import",
    );

    const zipFile = new File(
      [new Uint8Array([80, 75, 3, 4])],
      "workspace-shared-mcps.linger-agent.zip",
      { type: "application/zip" },
    );
    fireEvent.change(screen.getByTestId("agent-package-file-input"), {
      target: { files: [zipFile] },
    });

    const wsPreview = await screen.findByTestId(
      "agent-package-workspace-preview",
    );
    expect(wsPreview).toHaveTextContent("Shared MCPs (2)");

    const settingsCheckbox = screen.getByTestId(
      "import-workspace-settings-checkbox",
    );
    const rulesCheckbox = screen.getByTestId("import-workspace-rules-checkbox");
    const confirmBtn = screen.getByTestId(
      "agent-package-confirm-import-button",
    );

    // Unchecking both workspace checkboxes disables Confirm Import (nothing selected).
    fireEvent.click(settingsCheckbox);
    fireEvent.click(rulesCheckbox);
    expect(confirmBtn).toBeDisabled();

    // Re-checking only My Rules keeps Account global settings (including Shared MCPs) opted out.
    fireEvent.click(rulesCheckbox);
    expect(confirmBtn).not.toBeDisabled();
    fireEvent.click(confirmBtn);

    expect(
      await screen.findByTestId("agent-package-import-complete"),
    ).toBeVisible();
    expect(recordedCalls).toHaveLength(2);
    expect(recordedCalls[1]?.dryRun).toBe(false);
    expect(recordedCalls[1]?.fields).toMatchObject({
      import_my_rules: "true",
      import_account_settings: "false",
    });

    queryClient.clear();
  });

  it("prefers online ready computers and non-empty models in resolveDraftForComputer", () => {
    const resolved = resolveDraftForComputer(
      [
        {
          computer_id: "comp-offline",
          display_name: "Offline Node",
          status: "offline",
          workspace_grants: [],
          runtimes: [],
        },
        {
          computer_id: "comp-online",
          display_name: "MacBook Pro M4",
          status: "online",
          workspace_grants: [
            { grant_id: "wg-1", label: "Workspace", mode: "workspace-write" },
          ],
          runtimes: [
            {
              type: "claude",
              status: "ready",
              default_model: "",
              models: ["claude-sonnet-4-5"],
            },
          ],
        },
      ],
      {},
    );
    expect(resolved).toEqual({
      computerId: "comp-online",
      workspaceGrantId: "wg-1",
      runtimeType: "claude",
      model: "claude-sonnet-4-5",
      reasoningEffort: undefined,
    });
  });

  it("bounds workspace export Agent list height and provides search filtering preserving selection when >6 Agents exist (#1394)", async () => {
    const runtime = createTestTeamHubRuntime();
    const manyAgents: TeamHubTenantAgent[] = Array.from(
      { length: 9 },
      (_, idx) => ({
        ...sampleReleaseAgent,
        actor: {
          ...sampleReleaseAgent.actor,
          id: `actor-many-${idx + 1}`,
          display_name: idx === 7 ? "Security Auditor" : `Helper ${idx + 1}`,
        },
        agent_management_id: `mgmt-many-${idx + 1}`,
      }),
    );

    runtime.server.on("GET", "/v0/tenants/{tenantId}/agents", () => ({
      items: manyAgents,
    }));
    runtime.server.on("GET", "/v0/tenants/{tenantId}/another-me", () => ({
      configured: false,
    }));
    runtime.server.on("GET", "/v0/tenants/{tenantId}/rooms", () => ({
      items: [],
    }));
    runtime.server.on("GET", "/v0/tenants/{tenantId}/routines", () => ({
      items: [],
    }));

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter initialEntries={["/t/tenant-northstar/settings/data"]}>
            <Routes>
              <Route
                element={<DataMigrationSettingsPage />}
                path="/t/:tenantId/settings/data"
              />
            </Routes>
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const scrollBox = await screen.findByTestId("export-agent-list-scroll");
    expect(scrollBox).toHaveClass("overflow-y-auto");
    expect(scrollBox.className).toContain("max-h-[320px]");

    // Search input appears when >6 exportable Agents exist
    const searchInput = screen.getByTestId("export-agent-search");
    expect(screen.getByText("9 of 9 selected")).toBeVisible();

    // Filtering narrows visible rows without clearing hidden checked selections
    fireEvent.change(searchInput, { target: { value: "Security" } });
    expect(screen.getByText("Showing 1 of 9")).toBeVisible();
    expect(screen.getByTestId("export-agent-row-actor-many-8")).toBeVisible();
    expect(screen.queryByTestId("export-agent-row-actor-many-1")).toBeNull();
    expect(screen.getByText("9 of 9 selected")).toBeVisible();

    // Unchecking the filtered Agent only updates that Agent's selection
    const checkbox = screen
      .getByTestId("export-agent-row-actor-many-8")
      .querySelector("input[type='checkbox']") as HTMLInputElement;
    fireEvent.click(checkbox);
    expect(screen.getByText("8 of 9 selected")).toBeVisible();

    queryClient.clear();
  });
});
