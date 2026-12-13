// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { DataMigrationSettingsPage } from "@/features/settings/data-migration-settings-page";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubTenantAgent } from "@/features/teamhub/teamhub-types";
import { createTeamHubTestSeed } from "@/test/teamhub-seed";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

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
