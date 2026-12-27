// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { StrictMode } from "react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { getThemePreference, resetThemeForTest } from "@/app/theme";
import { DataMigrationSettingsPage } from "@/features/settings/data-migration-settings-page";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubTenantAgent } from "@/features/teamhub/teamhub-types";
import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";
import { createTeamHubTestSeed } from "@/test/teamhub-seed";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";

import { AgentPackageBlockedAlert } from "./agent-package-blocked-alert";
import { resetAgentPackageImportLocksForTest } from "./agent-package-import-view";
import {
  InlineRuntimeSelector,
  resolveDraftForComputer,
} from "./agent-package-runtime-selector";
import { AgentPackageTrialModal } from "./agent-package-trial-modal";

const defaultHuman = createTeamHubTestSeed().identity.actors[0]!;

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

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function renderDataMigrationPage(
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
                element={
                  <div data-testid="settings-general-route">Settings</div>
                }
                path="/t/:tenantId/settings/general"
              />
            </Routes>
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    ),
  };
}

function makeReadyImportPayload(
  dryRun: boolean,
  overrides?: {
    theme?: string;
    agentName?: string;
  },
) {
  const name = overrides?.agentName ?? "Release Guardian";
  return {
    dry_run: dryRun,
    blocked: false,
    encrypted: false,
    package_kind: "linger-agent",
    schema_version: "2.0",
    manifest: {
      schema_version: "2.0",
      package_kind: "linger-agent",
      name,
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
        manifest: {
          schema_version: "2.0",
          package_kind: "linger-agent",
          name,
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
                actor_id: "actor-imported-release",
                name,
                description: "Release auditor",
                agent_type: "general",
                action: "created",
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
    ...(dryRun
      ? {}
      : {
          ...(overrides?.theme
            ? {
                workspace_import: {
                  client_preferences: {
                    schema_version: 1,
                    theme: overrides.theme,
                  },
                },
              }
            : {}),
          post_import_checklist: [],
        }),
  };
}

afterEach(async () => {
  if (
    typeof window !== "undefined" &&
    typeof window.localStorage?.clear === "function"
  ) {
    window.localStorage.clear();
  }
  resetThemeForTest();
  resetAgentPackageImportLocksForTest();
  await setLanguage("en");
  resetLanguageForTest();
  vi.restoreAllMocks();
});

describe("AgentPackage Go-null safety & forward enums (#1122, Refs #1102)", () => {
  it("handles manifest.skills:null, runtime.models:null, plan.stripped:null, and unknown checklist.category without crashing", async () => {
    const runtime = createTestTeamHubRuntime();

    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/agents/import-package",
      ({ query }) => {
        const dryRun = query.get("dry_run") === "true";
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
              name: "Null Safe Agent",
              description: "Exercises Go null slices",
              agent_type: "general",
              has_memory: true,
              journal_months: null,
              demo_prompts: null,
              memory_files: null,
              skills: null,
              schedules_count: 0,
              mcp_servers_count: 0,
            },
            plan: {
              comes: null,
              stripped: null,
              warnings: null,
              required_connectors: null,
            },
            findings: null,
            available_computers: [
              {
                computer_id: "comp-null-models",
                display_name: "Build Mac",
                status: "online",
                workspace_grants: [
                  { grant_id: "wg-1", label: "Work", mode: "read_write" },
                ],
                runtimes: [
                  {
                    type: "pi",
                    status: "ready",
                    models: null,
                  },
                  {
                    type: "claude",
                    status: "ready",
                    default_model: "claude-sonnet-4-5",
                    models: ["claude-sonnet-4-5"],
                  },
                ],
              },
            ],
            agents: [
              {
                slug: "null-safe-agent",
                agent_type: "general",
                conflict_detected: false,
                effective_conflict_policy: "rename",
                runtime_resolution: {
                  status: "resolved",
                  match_kind: "default",
                  computer_id: "comp-null-models",
                  computer_display_name: "Build Mac",
                  workspace_grant_id: "wg-1",
                  runtime_type: "claude",
                  model: "claude-sonnet-4-5",
                },
                manifest: {
                  schema_version: "2.0",
                  package_kind: "linger-agent",
                  name: "Null Safe Agent",
                  description: "Exercises Go null slices",
                  agent_type: "general",
                  has_memory: true,
                  journal_months: null,
                  demo_prompts: null,
                  memory_files: null,
                  skills: null,
                  schedules_count: 0,
                  mcp_servers_count: 0,
                },
                plan: {
                  comes: null,
                  stripped: null,
                  warnings: null,
                  required_connectors: null,
                },
                ...(dryRun
                  ? {}
                  : {
                      imported_agent: {
                        actor_id: "actor-null-safe",
                        name: "Null Safe Agent",
                        description: "Exercises Go null slices",
                        agent_type: "general",
                        action: "created",
                        direct_room_id: "room-null-safe",
                        memory_imported: true,
                        skills_imported: 0,
                        skills_reused: 0,
                        schedules_imported: 0,
                        mcp_servers_imported: 0,
                      },
                    }),
              },
            ],
            ...(dryRun
              ? {}
              : {
                  post_import_checklist: [
                    {
                      category: "future_hardware_key_rebind_v3",
                      severity: "action_required",
                      agent_slug: "null-safe-agent",
                      agent_actor_id: "actor-null-safe",
                      agent_name: "Null Safe Agent",
                      title: "Rebind hardware key",
                      detail:
                        "Forward-compatible checklist item with agent link.",
                    },
                    {
                      category: "future_workspace_policy_v9",
                      severity: "future_severity_v9",
                      title: "Review workspace policy",
                      detail: "Forward-compatible workspace checklist item.",
                    },
                  ],
                }),
          }),
          {
            status: dryRun ? 200 : 201,
            headers: { "content-type": "application/json" },
          },
        );
      },
    );

    // Directly test resolveDraftForComputer when ready runtime has models: null.
    const resolved = resolveDraftForComputer(
      [
        {
          computer_id: "comp-null-models",
          display_name: "Build Mac",
          status: "online",
          workspace_grants: [
            { grant_id: "wg-1", label: "Work", mode: "read_write" },
          ],
          runtimes: [
            {
              type: "pi",
              status: "ready",
              models: null as unknown as string[],
            },
            {
              type: "claude",
              status: "ready",
              default_model: "claude-sonnet-4-5",
              models: ["claude-sonnet-4-5"],
            },
          ],
        },
      ],
      {},
    );
    expect(resolved.runtimeType).toBe("claude");
    expect(resolved.model).toBe("claude-sonnet-4-5");

    const { queryClient } = renderDataMigrationPage(
      runtime,
      "/t/tenant-northstar/settings/data?tab=import",
    );

    const zipFile = new File(
      [new Uint8Array([80, 75, 3, 4])],
      "null-safe.linger-agent.zip",
      { type: "application/zip" },
    );
    fireEvent.change(screen.getByTestId("agent-package-file-input"), {
      target: { files: [zipFile] },
    });

    const plan = await screen.findByTestId("agent-package-import-plan");
    expect(plan).toHaveTextContent("Null Safe Agent");
    expect(screen.queryByRole("alert")).toBeNull();

    const confirmBtn = screen.getByTestId(
      "agent-package-confirm-import-button",
    );
    expect(confirmBtn).toBeEnabled();
    fireEvent.click(confirmBtn);

    const complete = await screen.findByTestId("agent-package-import-complete");
    expect(complete).toHaveTextContent("Import complete");
    expect(
      screen.getByTestId("agent-package-start-chatting-primary"),
    ).toBeVisible();

    const checklist = screen.getByTestId("agent-package-post-import-checklist");
    expect(checklist).toHaveTextContent("Rebind hardware key");
    expect(checklist).toHaveTextContent("Review workspace policy");

    const agentLink = screen.getByRole("link", { name: "Open Agent" });
    expect(agentLink).toHaveAttribute(
      "href",
      "/t/tenant-northstar/rooms/room-null-safe/chat",
    );
    const settingsLink = screen.getByRole("link", { name: "Open Settings" });
    expect(settingsLink).toHaveAttribute(
      "href",
      "/t/tenant-northstar/settings/general",
    );

    queryClient.clear();
  });
});

describe("AgentPackage concurrency locks, epoch isolation & zh-CN localization (#1123)", () => {
  it("prevents duplicate export requests on 3 rapid synchronous clicks and releases lock in finally", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/tenants/{tenantId}/agents", () => ({
      items: [sampleReleaseAgent],
      page: { has_more: false },
    }));
    runtime.server.on("GET", "/v0/tenants/{tenantId}/routines", () => ({
      items: [],
      page: { has_more: false },
    }));

    let exportCalls = 0;
    const firstExportGate = createDeferred<Response>();

    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/agents/{agentId}/export-package",
      async () => {
        exportCalls += 1;
        if (exportCalls === 1) {
          return firstExportGate.promise;
        }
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

    const { queryClient } = renderDataMigrationPage(runtime);
    const submitBtn = await screen.findByTestId("agent-package-export-submit");

    // 3 rapid clicks within one tick before React disables the button.
    fireEvent.click(submitBtn);
    fireEvent.click(submitBtn);
    fireEvent.click(submitBtn);

    await waitFor(() => {
      expect(exportCalls).toBe(1);
    });

    firstExportGate.resolve(
      new Response(new Uint8Array([80, 75, 3, 4]), {
        status: 200,
        headers: {
          "content-type": "application/zip",
          "content-disposition":
            'attachment; filename="release-guardian.linger-agent.zip"',
        },
      }),
    );

    expect(
      await screen.findByTestId("agent-package-export-success"),
    ).toBeVisible();
    expect(exportCalls).toBe(1);

    // Lock was released in finally: a subsequent export click succeeds.
    await waitFor(() => {
      expect(submitBtn).toBeEnabled();
    });
    fireEvent.click(submitBtn);
    await waitFor(() => {
      expect(exportCalls).toBe(2);
    });

    queryClient.clear();
  });

  it("prevents duplicate import commits on 3 rapid clicks and disables blind-box starter chips while importing", async () => {
    const runtime = createTestTeamHubRuntime();
    let importCommitCalls = 0;
    const commitGate = createDeferred<Response>();

    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/agents/import-package",
      async ({ query }) => {
        const dryRun = query.get("dry_run") === "true";
        if (dryRun) {
          return new Response(JSON.stringify(makeReadyImportPayload(true)), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        importCommitCalls += 1;
        return commitGate.promise;
      },
    );

    const { queryClient } = renderDataMigrationPage(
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

    await screen.findByTestId("agent-package-import-plan");
    const confirmBtn = screen.getByTestId(
      "agent-package-confirm-import-button",
    );
    const starterChip = screen.getByTestId("agent-package-blind-box-starter-0");
    expect(starterChip).toBeEnabled();

    fireEvent.click(confirmBtn);
    fireEvent.click(confirmBtn);
    fireEvent.click(confirmBtn);

    await waitFor(() => {
      expect(importCommitCalls).toBe(1);
      expect(starterChip).toBeDisabled();
    });

    // Clicking disabled starter chip while importing must not open trial modal.
    fireEvent.click(starterChip);
    expect(screen.queryByTestId("agent-package-trial-modal")).toBeNull();

    commitGate.resolve(
      new Response(JSON.stringify(makeReadyImportPayload(false)), {
        status: 201,
        headers: { "content-type": "application/json" },
      }),
    );

    expect(
      await screen.findByTestId("agent-package-import-complete"),
    ).toBeVisible();
    expect(importCommitCalls).toBe(1);

    queryClient.clear();
  });

  it("discards stale import completion when a new file is dropped mid-import", async () => {
    const runtime = createTestTeamHubRuntime();
    let dryRunIndex = 0;
    const fileACommitGate = createDeferred<Response>();

    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/agents/import-package",
      async ({ query }) => {
        const dryRun = query.get("dry_run") === "true";
        if (dryRun) {
          dryRunIndex += 1;
          if (dryRunIndex === 1) {
            return new Response(
              JSON.stringify(
                makeReadyImportPayload(true, { agentName: "File A Guardian" }),
              ),
              {
                status: 200,
                headers: { "content-type": "application/json" },
              },
            );
          }
          return teamHubErrorResponse(400, "INVALID_ARCHIVE");
        }
        return fileACommitGate.promise;
      },
    );

    const { queryClient } = renderDataMigrationPage(
      runtime,
      "/t/tenant-northstar/settings/data?tab=import",
    );

    const fileA = new File(
      [new Uint8Array([80, 75, 3, 4])],
      "file-a.linger-agent.zip",
      { type: "application/zip" },
    );
    fireEvent.change(screen.getByTestId("agent-package-file-input"), {
      target: { files: [fileA] },
    });

    await screen.findByTestId("agent-package-import-plan");
    fireEvent.click(screen.getByTestId("agent-package-confirm-import-button"));

    // While File A commit is in-flight, drop corrupted File B.
    const fileB = new File(
      [new Uint8Array([0, 1, 2, 3])],
      "corrupted-file-b.linger-agent.zip",
      { type: "application/zip" },
    );
    fireEvent.drop(screen.getByTestId("agent-package-dropzone"), {
      dataTransfer: { files: [fileB] },
    });

    const fileBAlert = await screen.findByRole("alert");
    expect(fileBAlert).toBeVisible();
    expect(screen.getByTestId("agent-package-selected-file")).toHaveTextContent(
      "corrupted-file-b.linger-agent.zip",
    );

    // Now File A's slow commit resolves; it must NOT hijack File B's error page or apply theme.
    await act(async () => {
      fileACommitGate.resolve(
        new Response(
          JSON.stringify(
            makeReadyImportPayload(false, {
              agentName: "File A Guardian",
              theme: "dark",
            }),
          ),
          {
            status: 201,
            headers: { "content-type": "application/json" },
          },
        ),
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(screen.queryByTestId("agent-package-import-complete")).toBeNull();
    expect(screen.getByRole("alert")).toBeVisible();
    expect(screen.getByTestId("agent-package-selected-file")).toHaveTextContent(
      "corrupted-file-b.linger-agent.zip",
    );
    expect(getThemePreference()).not.toBe("dark");

    queryClient.clear();
  });

  it("prevents duplicate sandbox preview chat turns on rapid clicks and releases lock in finally", async () => {
    const runtime = createTestTeamHubRuntime();
    let previewChatCalls = 0;
    const firstTurnGate = createDeferred<Response>();

    const manifest = {
      schema_version: "1.1",
      package_kind: "linger-agent",
      name: "Release Guardian",
      description: "Checks release readiness.",
      demo_prompts: ["Audit our deploy plan", "Check rollback steps"],
      has_memory: false,
      memory_files: [],
      skills: [],
      schedules_count: 0,
      mcp_servers_count: 0,
    };

    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/agents/package-preview-chat",
      async () => {
        previewChatCalls += 1;
        if (previewChatCalls === 1) {
          return firstTurnGate.promise;
        }
        return new Response(
          JSON.stringify({
            manifest_summary: manifest,
            reply: `Sandbox reply #${previewChatCalls}`,
            turn_index: previewChatCalls,
            remaining_turns: Math.max(0, 3 - previewChatCalls),
            max_turns: 3,
            sandbox_guarantees: [
              "zero_persistence",
              "zero_tools",
              "zero_personal_data",
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    );

    const file = new File(
      [new Uint8Array([80, 75, 3, 4, 1, 2])],
      "release-guardian.linger-agent.zip",
      { type: "application/zip" },
    );

    render(
      <TeamHubRuntimeProvider runtime={runtime}>
        <AgentPackageTrialModal
          canImport={true}
          file={file}
          initialManifest={manifest}
          onClose={() => {}}
          onConfirmImport={() => {}}
          tenantId="tenant-northstar"
        />
      </TeamHubRuntimeProvider>,
    );

    const starterChip = screen.getByTestId("agent-package-trial-starter-0");
    // Rapid triple click before React re-renders disabled state.
    fireEvent.click(starterChip);
    fireEvent.click(starterChip);
    fireEvent.click(starterChip);

    await waitFor(() => {
      expect(previewChatCalls).toBe(1);
    });

    firstTurnGate.resolve(
      new Response(
        JSON.stringify({
          manifest_summary: manifest,
          reply: "Sandbox reply #1",
          turn_index: 1,
          remaining_turns: 2,
          max_turns: 3,
          sandbox_guarantees: [
            "zero_persistence",
            "zero_tools",
            "zero_personal_data",
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );

    expect(await screen.findByText("Sandbox reply #1")).toBeVisible();
    expect(previewChatCalls).toBe(1);
    expect(
      screen.getByTestId("agent-package-trial-turn-counter"),
    ).toHaveTextContent("1 / 3");

    // Lock released in finally: second turn can be sent normally.
    const input = screen.getByLabelText<HTMLTextAreaElement>("Trial message");
    fireEvent.change(input, { target: { value: "Follow-up question" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));

    expect(await screen.findByText("Sandbox reply #2")).toBeVisible();
    expect(previewChatCalls).toBe(2);
  });

  it("localizes thinking effort options and 422 secret severity badges in zh-CN", async () => {
    await setLanguage("zh-CN");

    const computers = [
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
            default_model: "claude-sonnet-4-5",
            models: ["claude-sonnet-4-5"],
          },
        ],
      },
    ];

    render(
      <div>
        <InlineRuntimeSelector
          computers={computers}
          onChange={() => {}}
          prefix="zh-test"
          value={{}}
        />
        <AgentPackageBlockedAlert
          mode="export"
          response={{
            blocked: true,
            code: "SECRET_SCAN_BLOCKED",
            message: "blocked",
            findings: [
              {
                file: "SOUL.md",
                line: 4,
                column: 2,
                rule: "generic_secret",
                severity: "high",
                masked_location: "SOUL.md:4:2",
                redacted_snippet: "TOKEN=[REDACTED]",
              },
              {
                file: "SOUL.md",
                line: 9,
                column: 1,
                rule: "openai_api_key",
                severity: "critical",
                masked_location: "SOUL.md:9:1",
                redacted_snippet: "OPENAI_API_KEY=[REDACTED]",
              },
            ],
            stripped: [],
          }}
        />
      </div>,
    );

    const effortSelect = screen.getByRole("combobox", {
      name: zhCN.agentPackage.runtimeTargetEffort,
    });
    expect(effortSelect).toHaveTextContent(
      zhCN.agentPackage.runtimeEffortDefault,
    );
    fireEvent.click(effortSelect);
    const effortOptions = await screen.findAllByRole("option");
    const effortOptionTexts = effortOptions.map((opt) =>
      opt.textContent?.trim(),
    );
    expect(effortOptionTexts).toEqual([
      zhCN.agentPackage.runtimeEffortDefault,
      zhCN.agentPackage.runtimeEffortLow,
      zhCN.agentPackage.runtimeEffortMedium,
      zhCN.agentPackage.runtimeEffortHigh,
    ]);
    expect(effortOptionTexts).not.toContain("low");
    expect(effortOptionTexts).not.toContain("medium");
    expect(effortOptionTexts).not.toContain("high");

    const severityBadges = screen
      .getAllByTestId("agent-package-finding-severity")
      .map((el) => el.textContent);
    expect(severityBadges).toEqual([
      zhCN.agentPackage.findingSeverityHigh,
      zhCN.agentPackage.findingSeverityCritical,
    ]);
    expect(severityBadges).not.toContain("HIGH");
    expect(severityBadges).not.toContain("high");
    expect(severityBadges).not.toContain("CRITICAL");
  });

  it("blocks concurrent imports when a second valid file is selected while import A is still in flight", async () => {
    const runtime = createTestTeamHubRuntime();
    let dryRunCount = 0;
    let commitCalls = 0;
    const fileACommitGate = createDeferred<Response>();

    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/agents/import-package",
      async ({ query }) => {
        const dryRun = query.get("dry_run") === "true";
        if (dryRun) {
          dryRunCount += 1;
          return new Response(
            JSON.stringify(
              makeReadyImportPayload(true, {
                agentName: dryRunCount === 1 ? "File A Agent" : "File B Agent",
              }),
            ),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        commitCalls += 1;
        if (commitCalls === 1) {
          return fileACommitGate.promise;
        }
        return new Response(
          JSON.stringify(
            makeReadyImportPayload(false, { agentName: "File B Agent" }),
          ),
          { status: 201, headers: { "content-type": "application/json" } },
        );
      },
    );

    const { queryClient } = renderDataMigrationPage(
      runtime,
      "/t/tenant-northstar/settings/data?tab=import",
    );

    const fileA = new File(
      [new Uint8Array([80, 75, 3, 4])],
      "file-a.linger-agent.zip",
      { type: "application/zip" },
    );
    fireEvent.change(screen.getByTestId("agent-package-file-input"), {
      target: { files: [fileA] },
    });

    expect(
      await screen.findByTestId("agent-package-import-plan"),
    ).toHaveTextContent("File A Agent");
    fireEvent.click(screen.getByTestId("agent-package-confirm-import-button"));
    await waitFor(() => {
      expect(commitCalls).toBe(1);
    });

    // While import A is still unresolved, drop a valid second file B.
    const fileB = new File(
      [new Uint8Array([80, 75, 3, 4])],
      "file-b.linger-agent.zip",
      { type: "application/zip" },
    );
    fireEvent.drop(screen.getByTestId("agent-package-dropzone"), {
      dataTransfer: { files: [fileB] },
    });

    await waitFor(() => {
      expect(screen.getByTestId("agent-package-import-plan")).toHaveTextContent(
        "File B Agent",
      );
    });

    // Confirm Import must stay disabled and never fire a concurrent import while import A is in flight.
    const confirmBtn = screen.getByTestId(
      "agent-package-confirm-import-button",
    );
    expect(confirmBtn).toBeDisabled();
    fireEvent.click(confirmBtn);
    expect(commitCalls).toBe(1);

    // Once import A settles, stale completion must not hijack File B, and the write lock releases cleanly.
    await act(async () => {
      fileACommitGate.resolve(
        new Response(
          JSON.stringify(
            makeReadyImportPayload(false, {
              agentName: "File A Agent",
              theme: "dark",
            }),
          ),
          { status: 201, headers: { "content-type": "application/json" } },
        ),
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(screen.queryByTestId("agent-package-import-complete")).toBeNull();
    expect(getThemePreference()).not.toBe("dark");
    expect(screen.getByTestId("agent-package-import-plan")).toHaveTextContent(
      "File B Agent",
    );

    await waitFor(() => {
      expect(confirmBtn).toBeEnabled();
    });
    fireEvent.click(confirmBtn);

    expect(
      await screen.findByTestId("agent-package-import-complete"),
    ).toBeVisible();
    expect(commitCalls).toBe(2);

    queryClient.clear();
  });

  it("keeps the tenant import write lock held across Import/Export tab switch unmount and remount", async () => {
    const runtime = createTestTeamHubRuntime();
    let dryRunCount = 0;
    let commitCalls = 0;
    const importAGate = createDeferred<Response>();

    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/agents/import-package",
      async ({ query }) => {
        const dryRun = query.get("dry_run") === "true";
        if (dryRun) {
          dryRunCount += 1;
          return new Response(
            JSON.stringify(
              makeReadyImportPayload(true, {
                agentName: dryRunCount === 1 ? "Tab File A" : "Tab File B",
              }),
            ),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        commitCalls += 1;
        if (commitCalls === 1) {
          return importAGate.promise;
        }
        return new Response(
          JSON.stringify(
            makeReadyImportPayload(false, { agentName: "Tab File B" }),
          ),
          { status: 201, headers: { "content-type": "application/json" } },
        );
      },
    );

    const { queryClient } = renderDataMigrationPage(
      runtime,
      "/t/tenant-northstar/settings/data?tab=import",
    );

    const fileA = new File(
      [new Uint8Array([80, 75, 3, 4])],
      "tab-file-a.linger-agent.zip",
      { type: "application/zip" },
    );
    fireEvent.change(screen.getByTestId("agent-package-file-input"), {
      target: { files: [fileA] },
    });

    expect(
      await screen.findByTestId("agent-package-import-plan"),
    ).toHaveTextContent("Tab File A");
    fireEvent.click(screen.getByTestId("agent-package-confirm-import-button"));
    await waitFor(() => {
      expect(commitCalls).toBe(1);
    });

    // Switch to Export tab (unmounting AgentPackageImportView), then switch back to Import tab.
    fireEvent.click(screen.getByTestId("data-migration-tab-export"));
    await waitFor(() => {
      expect(screen.queryByTestId("agent-package-import-view")).toBeNull();
    });
    fireEvent.click(screen.getByTestId("data-migration-tab-import"));
    expect(
      await screen.findByTestId("agent-package-import-view"),
    ).toBeVisible();

    // Select a valid second file B in the freshly remounted Import view.
    const fileB = new File(
      [new Uint8Array([80, 75, 3, 4])],
      "tab-file-b.linger-agent.zip",
      { type: "application/zip" },
    );
    fireEvent.change(screen.getByTestId("agent-package-file-input"), {
      target: { files: [fileB] },
    });

    expect(
      await screen.findByTestId("agent-package-import-plan"),
    ).toHaveTextContent("Tab File B");

    // Confirm Import must remain blocked while import A is still writing.
    const confirmBtn = screen.getByTestId(
      "agent-package-confirm-import-button",
    );
    expect(confirmBtn).toBeDisabled();
    fireEvent.click(confirmBtn);
    expect(commitCalls).toBe(1);

    // Once import A settles, the tenant lock releases and File B can be imported cleanly.
    await act(async () => {
      importAGate.resolve(
        new Response(
          JSON.stringify(
            makeReadyImportPayload(false, { agentName: "Tab File A" }),
          ),
          { status: 201, headers: { "content-type": "application/json" } },
        ),
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(confirmBtn).toBeEnabled();
    });
    fireEvent.click(confirmBtn);

    expect(
      await screen.findByTestId("agent-package-import-complete"),
    ).toBeVisible();
    expect(commitCalls).toBe(2);

    queryClient.clear();
  });

  it("recovers cleanly from React.StrictMode double-mount with initialPrompt and keeps controls interactive", async () => {
    const runtime = createTestTeamHubRuntime();
    let previewChatCalls = 0;

    const manifest = {
      schema_version: "1.1",
      package_kind: "linger-agent",
      name: "StrictMode Reviewer",
      description: "Verifies StrictMode double-mount safety.",
      demo_prompts: ["Check launch readiness", "Summarize risks"],
      has_memory: false,
      memory_files: [],
      skills: [],
      schedules_count: 0,
      mcp_servers_count: 0,
    };

    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/agents/package-preview-chat",
      async ({ body }) => {
        previewChatCalls += 1;
        const req = body as {
          messages: Array<{ role: "user" | "assistant"; content: string }>;
        };
        const userTurns = req.messages.filter((m) => m.role === "user").length;
        return new Response(
          JSON.stringify({
            manifest_summary: manifest,
            reply: `StrictMode reply #${userTurns}`,
            turn_index: userTurns,
            remaining_turns: Math.max(0, 3 - userTurns),
            max_turns: 3,
            sandbox_guarantees: [
              "zero_persistence",
              "zero_tools",
              "zero_personal_data",
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    );

    const file = new File(
      [new Uint8Array([80, 75, 3, 4, 1, 2])],
      "strict-mode.linger-agent.zip",
      { type: "application/zip" },
    );

    render(
      <StrictMode>
        <TeamHubRuntimeProvider runtime={runtime}>
          <AgentPackageTrialModal
            canImport={true}
            file={file}
            initialManifest={manifest}
            initialPrompt="Check launch readiness"
            onClose={() => {}}
            onConfirmImport={() => {}}
            tenantId="tenant-northstar"
          />
        </TeamHubRuntimeProvider>
      </StrictMode>,
    );

    expect(await screen.findByText("StrictMode reply #1")).toBeVisible();
    expect(previewChatCalls).toBe(1);

    const input = screen.getByLabelText<HTMLTextAreaElement>("Trial message");
    await waitFor(() => {
      expect(input).toBeEnabled();
    });

    // Resetting returns to interactive preset prompt chips (not stuck on busy).
    fireEvent.click(screen.getByRole("button", { name: "Start over" }));
    const starterChip = screen.getByTestId("agent-package-trial-starter-1");
    expect(starterChip).toBeEnabled();
    fireEvent.click(starterChip);

    expect(await screen.findByText("StrictMode reply #1")).toBeVisible();
    expect(previewChatCalls).toBe(2);
  });

  it("treats empty trial API replies as retryable errors without consuming turns or inserting blank messages", async () => {
    const runtime = createTestTeamHubRuntime();
    let callCount = 0;

    const manifest = {
      schema_version: "1.1",
      package_kind: "linger-agent",
      name: "Retryable Reviewer",
      description: "Checks empty-reply handling.",
      demo_prompts: ["Review this diff"],
      has_memory: false,
      memory_files: [],
      skills: [],
      schedules_count: 0,
      mcp_servers_count: 0,
    };

    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/agents/package-preview-chat",
      () => {
        callCount += 1;
        if (callCount === 1) {
          return new Response(
            JSON.stringify({
              manifest_summary: manifest,
              reply: "   ",
              turn_index: 1,
              remaining_turns: 2,
              max_turns: 3,
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({
            manifest_summary: manifest,
            reply: "Recovered valid reply",
            turn_index: 1,
            remaining_turns: 2,
            max_turns: 3,
            sandbox_guarantees: [
              "zero_persistence",
              "zero_tools",
              "zero_personal_data",
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    );

    const file = new File(
      [new Uint8Array([80, 75, 3, 4, 1, 2])],
      "retryable.linger-agent.zip",
      { type: "application/zip" },
    );

    render(
      <TeamHubRuntimeProvider runtime={runtime}>
        <AgentPackageTrialModal
          canImport={true}
          file={file}
          initialManifest={manifest}
          onClose={() => {}}
          onConfirmImport={() => {}}
          tenantId="tenant-northstar"
        />
      </TeamHubRuntimeProvider>,
    );

    fireEvent.click(screen.getByTestId("agent-package-trial-starter-0"));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Could not get a sandbox reply",
    );
    expect(
      screen.getByTestId("agent-package-trial-turn-counter"),
    ).toHaveTextContent("0 / 3 turns used");
    expect(document.querySelectorAll('[data-role="assistant"]')).toHaveLength(
      0,
    );
    const input = screen.getByLabelText<HTMLTextAreaElement>("Trial message");
    expect(input.value).toBe("Review this diff");

    // Retrying with the preserved draft succeeds cleanly.
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(await screen.findByText("Recovered valid reply")).toBeVisible();
    expect(
      screen.getByTestId("agent-package-trial-turn-counter"),
    ).toHaveTextContent("1 / 3 turns used");
    expect(callCount).toBe(2);
  });
});
