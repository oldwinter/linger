// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { getThemePreference, resetThemeForTest } from "@/app/theme";
import {
  tenantActorsQueryKey,
  tenantAgentAvailabilityQueryKey,
  tenantAgentsQueryKey,
  tenantRoomsQueryKey,
} from "@/features/rooms/room-queries";
import { DataMigrationSettingsPage } from "@/features/settings/data-migration-settings-page";
import { myRulesQueryKey } from "@/features/settings/my-rules-queries";
import { personalProfileQueryKey } from "@/features/settings/personal-profile-queries";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubTenantAgent } from "@/features/teamhub/teamhub-types";
import { resetLanguageForTest } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";
import { createTeamHubTestSeed } from "@/test/teamhub-seed";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";

import { AgentPackageTrialModal } from "./agent-package-trial-modal";
import { agentPackageMessages } from "./agent-package.messages";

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
  skill_bindings: [
    {
      skill_id: "skill-1",
      name: "Release Check",
      manifest_version: "1.0.0",
      description: "Checks release readiness.",
    },
  ],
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

function renderDataMigrationPage(
  runtime: ReturnType<typeof createTestTeamHubRuntime>,
  initialPath = "/t/tenant-northstar/settings/data",
  queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  }),
) {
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
  delete (window as { lingerDesktop?: unknown }).lingerDesktop;
  if (
    typeof window !== "undefined" &&
    typeof window.localStorage?.clear === "function"
  ) {
    window.localStorage.clear();
  }
  resetThemeForTest();
  resetLanguageForTest();
  vi.restoreAllMocks();
});

describe("DataMigrationSettingsPage", () => {
  it("shows 422 redacted_snippet findings on single export and supports one-click Auto-redact & Export with Desktop native save + reveal", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/tenants/{tenantId}/agents", () => ({
      items: [sampleReleaseAgent],
      page: { has_more: false },
    }));
    runtime.server.on("GET", "/v0/tenants/{tenantId}/routines", () => ({
      items: [],
      page: { has_more: false },
    }));

    const exportBodies: Array<Record<string, unknown>> = [];
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/agents/{agentId}/export-package",
      ({ body }) => {
        const payload = (body ?? {}) as Record<string, unknown>;
        exportBodies.push(payload);
        if (!payload.redact_secrets) {
          return new Response(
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
                  redacted_snippet: "OPENAI_API_KEY=[REDACTED]",
                },
              ],
              stripped: [],
            }),
            { status: 422, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(new Uint8Array([80, 75, 3, 4, 1, 2, 3, 4]), {
          status: 200,
          headers: {
            "content-type": "application/zip",
            "content-disposition":
              'attachment; filename="release-guardian.linger-agent.zip"',
            "x-linger-package-sha256":
              "abcdef1234567890abcdef1234567890abcdef1234567890abcdef1234567890",
            "x-linger-package-encrypted": "false",
            "x-linger-package-redactions-count": "1",
          },
        });
      },
    );

    const savePackage = vi.fn(async ({ filename, bytes }) => ({
      ok: true as const,
      path: `/Users/demo/Downloads/${filename}`,
      filename,
      sizeBytes: bytes.byteLength,
    }));
    const revealSavedPackage = vi.fn(async () => ({ ok: true as const }));
    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      platform: "darwin",
      agentPackages: { savePackage, revealSavedPackage },
    };

    const { queryClient } = renderDataMigrationPage(runtime);

    const submitBtn = await screen.findByTestId("agent-package-export-submit");
    fireEvent.click(submitBtn);

    const alert = await screen.findByTestId("agent-package-blocked-alert");
    expect(alert).toHaveTextContent(
      "Export paused: potential secrets detected",
    );
    expect(alert).toHaveTextContent(
      "SOUL.md · line 7, col 14 · openai_api_key",
    );
    expect(
      screen.getByTestId("agent-package-redacted-snippet"),
    ).toHaveTextContent("OPENAI_API_KEY=[REDACTED]");

    // Click one-click Auto-redact & Export
    fireEvent.click(screen.getByTestId("agent-package-auto-redact-button"));

    const successCard = await screen.findByTestId(
      "agent-package-export-success",
    );
    expect(successCard).toHaveTextContent("release-guardian.linger-agent.zip");
    expect(
      screen.getByTestId("agent-package-redactions-badge"),
    ).toHaveTextContent("1 secret redacted in copy");
    expect(successCard).toHaveTextContent("SHA-256 abcdef123456");
    expect(exportBodies).toHaveLength(2);
    expect(exportBodies[0]?.redact_secrets).toBeUndefined();
    expect(exportBodies[1]?.redact_secrets).toBe(true);
    expect(savePackage).toHaveBeenCalledOnce();

    // Desktop Reveal in Finder
    fireEvent.click(screen.getByTestId("agent-package-reveal-button"));
    await waitFor(() => {
      expect(revealSavedPackage).toHaveBeenCalledWith(
        "/Users/demo/Downloads/release-guardian.linger-agent.zip",
      );
    });

    queryClient.clear();
  });

  it("exports an encrypted full-machine bundle with L1 profile, My Rules, account settings, and collected client_preferences", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/tenants/{tenantId}/agents", () => ({
      items: [sampleAnotherMe, sampleReleaseAgent],
      page: { has_more: false },
    }));
    runtime.server.on("GET", "/v0/tenants/{tenantId}/routines", () => ({
      items: [],
      page: { has_more: false },
    }));

    const bundlePayloads: Array<Record<string, unknown>> = [];
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/agent-packages/export-bundle",
      ({ body }) => {
        bundlePayloads.push((body ?? {}) as Record<string, unknown>);
        return new Response(new Uint8Array([76, 71, 82, 69, 78, 67, 48, 49]), {
          status: 200,
          headers: {
            "content-type": "application/octet-stream",
            "content-disposition":
              'attachment; filename="full-backup.linger-backup.enc"',
            "x-linger-package-sha256": "11223344556677889900",
            "x-linger-package-encrypted": "true",
            "x-linger-package-redactions-count": "0",
          },
        });
      },
    );

    const { queryClient } = renderDataMigrationPage(runtime);

    // Wait for both agents to load
    expect(
      await screen.findByTestId("export-agent-row-actor-another-me"),
    ).toBeVisible();
    expect(
      screen.getByTestId("export-agent-row-actor-agent-release"),
    ).toBeVisible();

    // Enable all 3 workspace personal settings toggles
    fireEvent.click(screen.getByTestId("export-include-personal-profile"));
    fireEvent.click(screen.getByTestId("export-include-my-rules"));
    fireEvent.click(screen.getByTestId("export-include-account-settings"));

    // Switch to encrypted personal backup mode
    fireEvent.click(screen.getByTestId("export-mode-encrypted"));
    const submitBtn = screen.getByTestId("agent-package-export-submit");
    expect(submitBtn).toBeDisabled();

    // Short passphrase shows warning and stays disabled
    fireEvent.change(screen.getByTestId("export-passphrase-input"), {
      target: { value: "short" },
    });
    expect(
      screen.getByText("Use a passphrase of at least 8 characters."),
    ).toBeVisible();
    expect(submitBtn).toBeDisabled();

    // Matching 8+ char passphrase enables export
    fireEvent.change(screen.getByTestId("export-passphrase-input"), {
      target: { value: "CorrectHorseBattery99!" },
    });
    fireEvent.change(screen.getByTestId("export-passphrase-confirm-input"), {
      target: { value: "CorrectHorseBattery99!" },
    });
    expect(submitBtn).toBeEnabled();

    fireEvent.click(submitBtn);

    const successCard = await screen.findByTestId(
      "agent-package-export-success",
    );
    expect(successCard).toHaveTextContent("full-backup.linger-backup.enc");
    expect(successCard).toHaveTextContent("Encrypted");

    expect(bundlePayloads).toHaveLength(1);
    expect(bundlePayloads[0]).toMatchObject({
      include_all_agents: true,
      include_personal_profile: true,
      include_my_rules: true,
      include_account_settings: true,
      passphrase: "CorrectHorseBattery99!",
    });
    expect(bundlePayloads[0]?.client_preferences).toMatchObject({
      schema_version: 1,
      theme: expect.any(String),
      language: expect.any(String),
    });

    queryClient.clear();
  });

  it("auto dry-runs encrypted bundles, unlocks inline passphrase, renders runtime mapping + workspace merge + Post-import Checklist, applies client_preferences, and invalidates sidebar rooms", async () => {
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

        if (!fields.passphrase) {
          return teamHubErrorResponse(422, "PASSPHRASE_REQUIRED");
        }
        if (fields.passphrase !== "SecretMove2026!") {
          return teamHubErrorResponse(422, "INVALID_PASSPHRASE");
        }

        const baseResponse = {
          dry_run: dryRun,
          blocked: false,
          encrypted: true,
          package_kind: "linger-agent-bundle",
          schema_version: "2.0",
          manifest: {
            schema_version: "2.0",
            package_kind: "linger-agent-bundle",
            name: "Full Machine Backup",
            description: "2 Agents",
            has_memory: true,
            memory_files: [],
            skills: ["release-check"],
            schedules_count: 1,
            mcp_servers_count: 1,
          },
          plan: {
            comes: [],
            stripped: [
              {
                kind: "oauth_token",
                name: "github",
                reason: "OAuth tokens never leave the source device.",
              },
            ],
            warnings: [],
            required_connectors: ["github"],
          },
          findings: [],
          available_computers: [
            {
              computer_id: "comp-new",
              display_name: "New MacBook Pro",
              status: "online",
              workspace_grants: [
                {
                  grant_id: "wg-new",
                  label: "Workspace",
                  mode: "read_write",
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
              slug: "another-me",
              agent_type: "anotherme",
              conflict_detected: true,
              existing_actor_id: "actor-existing-am",
              existing_agent_name: "Another Me",
              effective_conflict_policy: "merge_into_another_me",
              runtime_resolution: {
                status: "resolved",
                match_kind: "exact",
                suggested: { runtime_type: "codex", model: "openai/gpt-5.4" },
                computer_id: "comp-new",
                computer_display_name: "New MacBook Pro",
                workspace_grant_id: "wg-new",
                workspace_grant_label: "Workspace",
                runtime_type: "codex",
                model: "openai/gpt-5.4",
              },
              manifest: {
                schema_version: "2.0",
                package_kind: "linger-agent",
                name: "Another Me",
                description: "Personal delegate",
                agent_type: "anotherme",
                has_memory: true,
                journal_months: ["2026-12"],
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
              conflict_detected: false,
              effective_conflict_policy: "rename",
              runtime_resolution: {
                status: "resolved",
                match_kind: "cross_harness_fallback",
                suggested: {
                  runtime_type: "claude",
                  model: "claude-sonnet-4-5",
                },
                computer_id: "comp-new",
                computer_display_name: "New MacBook Pro",
                workspace_grant_id: "wg-new",
                workspace_grant_label: "Workspace",
                runtime_type: "codex",
                model: "openai/gpt-5.4",
                reason:
                  "Claude Code is not installed; mapped to Codex (openai/gpt-5.4).",
              },
              manifest: {
                schema_version: "2.0",
                package_kind: "linger-agent",
                name: "Release Guardian",
                description: "Release auditor",
                agent_type: "general",
                has_avatar_image: true,
                has_memory: true,
                has_look_around: true,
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
              ...(dryRun
                ? {}
                : {
                    imported_agent: {
                      actor_id: "actor-imported-release",
                      name: "Release Guardian",
                      description: "Release auditor",
                      agent_type: "general",
                      action: "created",
                      direct_room_id: "room-release-direct",
                      memory_imported: true,
                      skills_imported: 1,
                      skills_reused: 0,
                      schedules_imported: 1,
                      look_around_imported: true,
                      mcp_servers_imported: 1,
                    },
                  }),
            },
          ],
          workspace_preview: {
            has_personal_profile: true,
            has_user_memory: true,
            has_my_rules: true,
            my_rules_count: 3,
            has_account_profile: true,
            has_voice_settings: true,
            system_model_routes_count: 2,
            has_privacy_router: true,
            has_client_preferences: true,
            shared_mcps_count: 1,
          },
          ...(dryRun
            ? {}
            : {
                workspace_import: {
                  personal_profile_action: "merged",
                  user_memory_action: "merged",
                  my_rules_action: "merged",
                  account_profile_action: "merged",
                  voice_settings_action: "merged",
                  system_model_routes_action: "merged",
                  privacy_router_action: "merged",
                  shared_mcps_imported: 1,
                  client_preferences: {
                    schema_version: 1,
                    theme: "dark",
                  },
                },
                post_import_checklist: [
                  {
                    category: "oauth_connector",
                    severity: "action_required",
                    agent_slug: "release-guardian",
                    agent_actor_id: "actor-imported-release",
                    agent_name: "Release Guardian",
                    title: "Reconnect github connector",
                    detail: "Authorize github in Connectors on this computer.",
                    target_name: "github",
                  },
                  {
                    category: "routine_enable",
                    severity: "review",
                    agent_slug: "release-guardian",
                    agent_actor_id: "actor-imported-release",
                    agent_name: "Release Guardian",
                    title: "Review imported Routine",
                    detail: "Daily check starts disabled for safety.",
                    target_name: "Daily check",
                  },
                ],
              }),
        };

        return new Response(JSON.stringify(baseResponse), {
          status: dryRun ? 200 : 201,
          headers: { "content-type": "application/json" },
        });
      },
    );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries");

    renderDataMigrationPage(
      runtime,
      "/t/tenant-northstar/settings/data?tab=import",
      queryClient,
    );

    // Selecting file immediately auto-runs dry_run=true without needing a second click
    const encFile = new File(
      [new Uint8Array([76, 71, 82, 69, 78, 67, 48, 49])],
      "machine.linger-backup.enc",
      { type: "application/octet-stream" },
    );
    fireEvent.change(screen.getByTestId("agent-package-file-input"), {
      target: { files: [encFile] },
    });

    // Inline passphrase form appears on PASSPHRASE_REQUIRED
    expect(
      await screen.findByTestId("agent-package-passphrase-form"),
    ).toBeVisible();
    expect(recordedCalls).toHaveLength(1);
    expect(recordedCalls[0]?.dryRun).toBe(true);

    // Wrong passphrase displays inline error
    fireEvent.change(screen.getByTestId("import-passphrase-input"), {
      target: { value: "WrongPass123" },
    });
    fireEvent.click(screen.getByTestId("import-unlock-submit"));
    expect(
      await screen.findByTestId("agent-package-passphrase-error"),
    ).toHaveTextContent("Incorrect passphrase");

    // Correct passphrase unlocks dry-run preview
    fireEvent.change(screen.getByTestId("import-passphrase-input"), {
      target: { value: "SecretMove2026!" },
    });
    fireEvent.click(screen.getByTestId("import-unlock-submit"));

    const plan = await screen.findByTestId("agent-package-import-plan");
    expect(plan).toHaveTextContent("Migration bundle");
    expect(plan).toHaveTextContent("Cross-runtime auto-mapped");
    expect(plan).toHaveTextContent("Exact match");
    expect(
      screen.getByTestId("agent-package-workspace-preview"),
    ).toHaveTextContent("My Rules (3)");
    // Encrypted bundle gracefully hides 3-turn sandbox trial
    expect(screen.queryByTestId("agent-package-blind-box-card")).toBeNull();

    // Confirm import
    fireEvent.click(screen.getByTestId("agent-package-confirm-import-button"));

    const complete = await screen.findByTestId("agent-package-import-complete");
    expect(complete).toHaveTextContent("Import complete");
    expect(complete).toHaveTextContent(
      "Local UI preferences applied to this device.",
    );
    expect(getThemePreference()).toBe("dark");

    // Post-import checklist groups and deep links render
    const checklist = screen.getByTestId("agent-package-post-import-checklist");
    expect(checklist).toHaveTextContent("Action required");
    expect(checklist).toHaveTextContent("Reconnect github connector");
    expect(checklist).toHaveTextContent("Review & enable");
    expect(checklist).toHaveTextContent("Review imported Routine");

    // Verifies critical TanStack Query caches were invalidated
    const invalidatedKeys = invalidateSpy.mock.calls.map((call) =>
      JSON.stringify(call[0]?.queryKey),
    );
    expect(invalidatedKeys).toContain(
      JSON.stringify(tenantRoomsQueryKey("tenant-northstar")),
    );
    expect(invalidatedKeys).toContain(
      JSON.stringify(tenantAgentsQueryKey("tenant-northstar")),
    );
    expect(invalidatedKeys).toContain(
      JSON.stringify(tenantActorsQueryKey("tenant-northstar")),
    );
    expect(invalidatedKeys).toContain(
      JSON.stringify(tenantAgentAvailabilityQueryKey("tenant-northstar")),
    );
    expect(invalidatedKeys).toContain(
      JSON.stringify(myRulesQueryKey("tenant-northstar")),
    );
    expect(invalidatedKeys).toContain(
      JSON.stringify(personalProfileQueryKey("tenant-northstar")),
    );

    // Start chatting CTA navigates to Direct Room
    fireEvent.click(screen.getByTestId("agent-package-start-chatting-primary"));
    expect(await screen.findByTestId("chat-room-route")).toBeVisible();

    queryClient.clear();
  });

  it("shows non-deadlocked needs_setup guidance when no local computer is ready", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/agents/import-package",
      () => ({
        dry_run: true,
        blocked: false,
        package_kind: "linger-agent",
        schema_version: "2.0",
        manifest: {
          schema_version: "2.0",
          package_kind: "linger-agent",
          name: "Solo Analyst",
          description: "Needs a computer.",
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
        agents: [
          {
            slug: "solo-analyst",
            agent_type: "general",
            conflict_detected: false,
            effective_conflict_policy: "rename",
            runtime_resolution: {
              status: "needs_setup",
              match_kind: "needs_setup",
              reason: "No online local computer with a ready runtime found.",
            },
            manifest: {
              schema_version: "2.0",
              package_kind: "linger-agent",
              name: "Solo Analyst",
              description: "Needs a computer.",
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
          },
        ],
      }),
    );

    const { queryClient } = renderDataMigrationPage(
      runtime,
      "/t/tenant-northstar/settings/data?tab=import",
    );

    const zipFile = new File(
      [new Uint8Array([80, 75, 3, 4])],
      "solo.linger-agent.zip",
      { type: "application/zip" },
    );
    fireEvent.change(screen.getByTestId("agent-package-file-input"), {
      target: { files: [zipFile] },
    });

    const banner = await screen.findByTestId(
      "agent-package-needs-setup-banner",
    );
    expect(banner).toHaveTextContent("No ready local computer detected");
    expect(
      screen.getByRole("link", { name: /Open Settings › Computers/i }),
    ).toHaveAttribute("href", "/t/tenant-northstar/settings/computers");
    expect(
      screen.getByRole("button", { name: "Re-check computers" }),
    ).toBeEnabled();
    expect(
      screen.getByTestId("agent-package-confirm-import-button"),
    ).toBeDisabled();

    queryClient.clear();
  });

  it("supports 3-turn stateless sandbox trial for plaintext single-Agent archives and enforces 3-turn limit + size guard", async () => {
    const runtime = createTestTeamHubRuntime();
    const v11Manifest = {
      schema_version: "1.1",
      package_kind: "linger-agent",
      name: "Release Guardian",
      description: "Checks release readiness.",
      tagline: "Sharp launch partner with zero fluff",
      demo_prompts: [
        "Audit our Friday deploy plan",
        "Check rollback readiness",
      ],
      has_memory: false,
      memory_files: [],
      skills: [],
      schedules_count: 0,
      mcp_servers_count: 0,
    };

    let failNextWithRateLimit = true;
    let previewCalls = 0;
    let confirmedImportCalls = 0;

    runtime.server
      .on(
        "POST",
        "/v0/tenants/{tenantId}/agents/import-package",
        ({ query }) => {
          const dryRun = query.get("dry_run") === "true";
          if (!dryRun) {
            confirmedImportCalls += 1;
          }
          return new Response(
            JSON.stringify({
              dry_run: dryRun,
              blocked: false,
              encrypted: false,
              package_kind: "linger-agent",
              schema_version: "1.1",
              manifest: v11Manifest,
              plan: {
                comes: [],
                stripped: [],
                warnings: [],
                required_connectors: [],
              },
              findings: [],
              available_computers: [
                {
                  computer_id: "comp-1",
                  display_name: "Mac Studio",
                  status: "online",
                  workspace_grants: [
                    { grant_id: "wg-1", label: "Work", mode: "read_write" },
                  ],
                  runtimes: [
                    {
                      type: "claude",
                      status: "ready",
                      default_model: "sonnet",
                      models: ["sonnet"],
                    },
                  ],
                },
              ],
              agents: [
                {
                  slug: "release-guardian",
                  agent_type: "general",
                  conflict_detected: false,
                  effective_conflict_policy: "rename",
                  runtime_resolution: {
                    status: "resolved",
                    match_kind: "exact",
                    computer_id: "comp-1",
                    computer_display_name: "Mac Studio",
                    workspace_grant_id: "wg-1",
                    runtime_type: "claude",
                    model: "sonnet",
                  },
                  manifest: v11Manifest,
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
                          actor_id: "actor-new",
                          name: "Release Guardian",
                          description: v11Manifest.description,
                          action: "created",
                          direct_room_id: "room-new-direct",
                          memory_imported: false,
                          skills_imported: 0,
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

    const { queryClient, unmount } = renderDataMigrationPage(
      runtime,
      "/t/tenant-northstar/settings/data?tab=import",
    );

    const file = new File(
      [new Uint8Array([80, 75, 3, 4, 1, 2])],
      "release-guardian.linger-agent.zip",
      { type: "application/zip" },
    );
    fireEvent.change(screen.getByTestId("agent-package-file-input"), {
      target: { files: [file] },
    });

    const card = await screen.findByTestId("agent-package-blind-box-card");
    expect(card).toBeVisible();

    fireEvent.click(screen.getByTestId("agent-package-open-trial-button"));
    expect(
      await screen.findByTestId("agent-package-trial-modal"),
    ).toBeVisible();

    // Turn 1 hits 429 -> keeps draft editable without consuming a turn
    fireEvent.click(screen.getByTestId("agent-package-trial-starter-0"));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "2 concurrent trials",
    );
    const input = screen.getByLabelText<HTMLTextAreaElement>("Trial message");
    expect(input.value).toBe("Audit our Friday deploy plan");

    // Retry turn 1, then turns 2 & 3
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(await screen.findByText("Sandbox reply #1")).toBeVisible();

    fireEvent.change(input, { target: { value: "Check rollback readiness" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(await screen.findByText("Sandbox reply #2")).toBeVisible();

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
    expect(
      await screen.findByTestId("agent-package-import-complete"),
    ).toBeVisible();

    // Oversized file.size (>18 MB decoded ceiling) rejected before encoding
    unmount();
    const oversizedFile = new File(
      [new Uint8Array([1, 2])],
      "huge.linger-agent.zip",
      { type: "application/zip" },
    );
    Object.defineProperty(oversizedFile, "size", { value: 20 * 1024 * 1024 });
    const arrayBufferSpy = vi.spyOn(oversizedFile, "arrayBuffer");
    render(
      <TeamHubRuntimeProvider runtime={runtime}>
        <AgentPackageTrialModal
          canImport={false}
          file={oversizedFile}
          initialManifest={v11Manifest}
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
    const zh = zhCN.agentPackage as Record<
      string,
      string | Record<string, string>
    >;
    for (const key of Object.keys(agentPackageMessages)) {
      const value = zh[key];
      expect(value).toBeDefined();
      const strings =
        typeof value === "string" ? [value] : Object.values(value ?? {});
      expect(strings.length).toBeGreaterThan(0);
      for (const text of strings) {
        expect(text.length).toBeGreaterThan(0);
        expect(text).not.toMatch(/[!！]/u);
      }
    }
  });
});
