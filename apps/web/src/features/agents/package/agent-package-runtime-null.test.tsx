// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import {
  importAgentPackage,
  type AgentPackageBlockedResponse,
  type AgentPackageImportAgentItem,
  type AgentPackageImportResponse,
  type AgentPackageTargetComputer,
} from "./agent-package-api";
import { AgentPackageBlockedAlert } from "./agent-package-blocked-alert";
import { AgentPackageImportAgentCard } from "./agent-package-import-agent-card";
import { AgentPackageImportCompleteView } from "./agent-package-import-complete";
import {
  AgentPackageImportView,
  normalizeWorkspacePreview,
  resetAgentPackageImportLocksForTest,
} from "./agent-package-import-view";
import {
  hasReadyComputerRuntime,
  InlineRuntimeSelector,
  isCompleteRuntimeDraft,
  resolveDraftForComputer,
  runtimeDisplayLabel,
} from "./agent-package-runtime-selector";

afterEach(() => {
  cleanup();
  resetAgentPackageImportLocksForTest();
  vi.restoreAllMocks();
});

const readyComputer: AgentPackageTargetComputer = {
  computer_id: "comp-1",
  display_name: "Mac Studio",
  status: "online",
  workspace_grants: [{ grant_id: "grant-1", label: "Workspace", mode: "rw" }],
  runtimes: [
    {
      type: "claude",
      status: "ready",
      default_model: "claude-sonnet-4-5",
      models: ["claude-sonnet-4-5"],
    },
  ],
};

function makeNullResolutionAgent(): AgentPackageImportAgentItem {
  return {
    slug: "null-runtime-agent",
    agent_type: "general",
    manifest: {
      schema_version: "1",
      package_kind: "agent",
      agent_type: "general",
      name: "Null Runtime Agent",
      description: "Agent preview payload with Go runtime_resolution: null",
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
    conflict_detected: false,
    effective_conflict_policy: "rename",
    runtime_resolution:
      null as unknown as AgentPackageImportAgentItem["runtime_resolution"],
  };
}

describe("AgentPackageImport null runtime_resolution resilience (#1284)", () => {
  it("renders AgentPackageImportAgentCard cleanly when runtime_resolution is null and allows toggling custom runtime", () => {
    const item = makeNullResolutionAgent();
    const onUpdateDraft = (
      _slug: string,
      updater: (current: {
        include: boolean;
        name: string;
        conflictPolicy: "rename";
        useCustomRuntime: boolean;
        runtime: Record<string, string | undefined>;
      }) => unknown,
    ) => {
      updater({
        include: true,
        name: "",
        conflictPolicy: "rename",
        useCustomRuntime: false,
        runtime: {},
      });
    };

    render(
      <AgentPackageImportAgentCard
        availableComputers={[readyComputer]}
        draft={{
          include: true,
          name: "",
          conflictPolicy: "rename",
          useCustomRuntime: false,
          runtime: {},
        }}
        globalRuntimeOverride={{}}
        isMultiAgentBundle={false}
        item={item}
        onUpdateDraft={onUpdateDraft as never}
        useGlobalRuntimeOverride={false}
      />,
    );

    expect(screen.getByText("Null Runtime Agent")).toBeVisible();
    expect(screen.getByText("Local computer needed")).toBeVisible();

    const customCheckbox = screen.getByRole("checkbox", {
      name: /customize computer & runtime/i,
    });
    expect(() => fireEvent.click(customCheckbox)).not.toThrow();
  });

  it("handles dry-run preview response containing runtime_resolution: null without throwing TypeError", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const item = makeNullResolutionAgent();

    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/agents/import-package",
      () => ({
        dry_run: true,
        schema_version: "1",
        package_kind: "agent",
        encrypted: false,
        manifest: item.manifest,
        plan: item.plan,
        agents: [item],
        available_computers: [readyComputer],
      }),
    );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter initialEntries={[`/t/${tenantId}/settings/data`]}>
            <Routes>
              <Route
                element={<AgentPackageImportView tenantId={tenantId} />}
                path="/t/:tenantId/settings/data"
              />
            </Routes>
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const fileInput = screen.getByTestId("agent-package-file-input");
    const file = new File(["pkg-bytes"], "null-runtime.linger-agent", {
      type: "application/octet-stream",
    });
    Object.defineProperty(file, "arrayBuffer", {
      value: async () => new Uint8Array([1, 2, 3, 4]).buffer,
    });
    fireEvent.change(fileInput, { target: { files: [file] } });

    expect(
      await screen.findByTestId("agent-package-import-plan"),
    ).toBeVisible();
    expect(screen.getByText("Null Runtime Agent")).toBeVisible();
    expect(screen.queryByText(/Cannot read properties of null/i)).toBeNull();

    // Selecting global runtime override resolves the missing runtime_resolution cleanly.
    const globalToggle = screen.getByTestId("import-global-runtime-toggle");
    fireEvent.click(globalToggle);
    await waitFor(() =>
      expect(
        screen.getByTestId("agent-package-confirm-import-button"),
      ).toBeEnabled(),
    );
  });

  it("handles dry-run preview response with manifest: null and all nullable sub-fields null without crashing", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;

    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/agents/import-package",
      () =>
        new Response(
          JSON.stringify({
            package_kind: "linger-agent",
            manifest: null,
            agents: null,
            available_computers: null,
            plan: null,
            workspace_preview: null,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter initialEntries={[`/t/${tenantId}/settings/data`]}>
            <Routes>
              <Route
                element={<AgentPackageImportView tenantId={tenantId} />}
                path="/t/:tenantId/settings/data"
              />
            </Routes>
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const file = new File(
      [new Uint8Array([80, 75, 3, 4])],
      "null-manifest.linger-agent.zip",
      { type: "application/zip" },
    );
    fireEvent.change(screen.getByTestId("agent-package-file-input"), {
      target: { files: [file] },
    });

    expect(
      await screen.findByTestId("agent-package-import-plan"),
    ).toBeVisible();
    expect(screen.getByTestId("agent-package-empty-preview")).toBeVisible();
    expect(
      screen.getByTestId("agent-package-confirm-import-button"),
    ).toBeDisabled();
    expect(screen.queryByTestId("agent-package-blind-box-card")).toBeNull();
  });

  it("handles empty object dry-run preview response with omitted manifest and schema_version", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;

    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/agents/import-package",
      () =>
        new Response(JSON.stringify({}), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter initialEntries={[`/t/${tenantId}/settings/data`]}>
            <Routes>
              <Route
                element={<AgentPackageImportView tenantId={tenantId} />}
                path="/t/:tenantId/settings/data"
              />
            </Routes>
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const file = new File(
      [new Uint8Array([80, 75, 3, 4])],
      "empty-preview.linger-agent.zip",
      { type: "application/zip" },
    );
    fireEvent.change(screen.getByTestId("agent-package-file-input"), {
      target: { files: [file] },
    });

    expect(
      await screen.findByTestId("agent-package-import-plan"),
    ).toBeVisible();
    expect(screen.getByTestId("agent-package-empty-preview")).toBeVisible();
    expect(
      screen.getByTestId("agent-package-confirm-import-button"),
    ).toBeDisabled();
  });

  it("renders agent card safely when an item in agents has manifest: null and malformed arrays", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;

    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/agents/import-package",
      () =>
        new Response(
          JSON.stringify({
            dry_run: true,
            package_kind: "linger-agent-bundle",
            manifest: null,
            available_computers: [null, readyComputer],
            plan: {
              stripped: [null],
              warnings: [null, "", "Verify connector credentials"],
            },
            agents: [
              null,
              {
                slug: "malformed-agent",
                agent_type: "general",
                conflict_detected: true,
                effective_conflict_policy: "rename",
                runtime_resolution: null,
                manifest: null,
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter initialEntries={[`/t/${tenantId}/settings/data`]}>
            <Routes>
              <Route
                element={<AgentPackageImportView tenantId={tenantId} />}
                path="/t/:tenantId/settings/data"
              />
            </Routes>
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const file = new File(
      [new Uint8Array([80, 75, 3, 4])],
      "malformed-agents.linger-agent.zip",
      { type: "application/zip" },
    );
    fireEvent.change(screen.getByTestId("agent-package-file-input"), {
      target: { files: [file] },
    });

    const card = await screen.findByTestId("import-agent-card-malformed-agent");
    expect(card).toBeVisible();
    expect(card).toHaveTextContent("malformed-agent");
    expect(screen.getByText("Verify connector credentials")).toBeVisible();

    const nameInput = screen.getByPlaceholderText("Keep package name");
    expect(() =>
      fireEvent.change(nameInput, { target: { value: "Recovered Agent" } }),
    ).not.toThrow();
  });

  it("guards non-string default_model in resolveDraftForComputer and InlineRuntimeSelector harness switching", async () => {
    const malformedComputer = {
      computer_id: "comp-malformed",
      display_name: "Malformed Host",
      status: "online",
      workspace_grants: [
        { grant_id: "grant-1", label: "Workspace", mode: "rw" },
      ],
      runtimes: [
        {
          type: "claude",
          status: "ready",
          default_model: 42 as unknown as string,
          models: ["claude-sonnet-4-5"],
        },
        {
          type: "codex",
          status: "ready",
          default_model: { id: "bad-object" } as unknown as string,
          models: ["gpt-5.4"],
        },
      ],
    } satisfies AgentPackageTargetComputer;

    const resolved = resolveDraftForComputer([malformedComputer], {});
    expect(resolved).toMatchObject({
      computerId: "comp-malformed",
      workspaceGrantId: "grant-1",
      runtimeType: "claude",
      model: "claude-sonnet-4-5",
    });

    const changes: Array<Record<string, unknown>> = [];
    render(
      <InlineRuntimeSelector
        computers={[malformedComputer]}
        onChange={(next) => changes.push(next as Record<string, unknown>)}
        prefix="test"
        value={resolved}
      />,
    );

    const harnessSelect = screen.getByRole("combobox", { name: "Runtime" });
    fireEvent.click(harnessSelect);
    const codexOption = await screen.findByRole("option", { name: "Codex" });
    expect(() => fireEvent.click(codexOption)).not.toThrow();
    expect(changes).toContainEqual(
      expect.objectContaining({
        runtimeType: "codex",
        model: "gpt-5.4",
      }),
    );
  });

  it("guards non-string existing_agent_name and manifest.name during rename in hasAnyNeedsSetupAgent", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;

    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/agents/import-package",
      () =>
        new Response(
          JSON.stringify({
            dry_run: true,
            package_kind: "linger-agent",
            manifest: { name: 98765 },
            available_computers: [readyComputer],
            agents: [
              {
                slug: "numeric-name-agent",
                agent_type: "general",
                conflict_detected: true,
                existing_agent_name: { bad: "name" },
                effective_conflict_policy: "overwrite",
                runtime_resolution: {
                  status: "needs_setup",
                  match_kind: "needs_setup",
                },
                manifest: { name: 98765 },
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter initialEntries={[`/t/${tenantId}/settings/data`]}>
            <Routes>
              <Route
                element={<AgentPackageImportView tenantId={tenantId} />}
                path="/t/:tenantId/settings/data"
              />
            </Routes>
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const file = new File(
      [new Uint8Array([80, 75, 3, 4])],
      "numeric-name.linger-agent.zip",
      { type: "application/zip" },
    );
    fireEvent.change(screen.getByTestId("agent-package-file-input"), {
      target: { files: [file] },
    });

    const card = await screen.findByTestId(
      "import-agent-card-numeric-name-agent",
    );
    expect(card).toBeVisible();

    const nameInput = screen.getByPlaceholderText("Keep package name");
    expect(() =>
      fireEvent.change(nameInput, { target: { value: "Renamed Agent" } }),
    ).not.toThrow();
    expect(
      screen.getByTestId("agent-package-confirm-import-button"),
    ).toBeDisabled();
  });

  it("treats array-valued manifest and workspace_preview as empty preview instead of synthesizing a phantom card", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;

    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/agents/import-package",
      () =>
        new Response(
          JSON.stringify({
            dry_run: true,
            package_kind: "linger-agent",
            manifest: [],
            agents: [[]],
            available_computers: [[]],
            plan: [],
            workspace_preview: [],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter initialEntries={[`/t/${tenantId}/settings/data`]}>
            <Routes>
              <Route
                element={<AgentPackageImportView tenantId={tenantId} />}
                path="/t/:tenantId/settings/data"
              />
            </Routes>
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const file = new File(
      [new Uint8Array([80, 75, 3, 4])],
      "array-manifest.linger-agent.zip",
      { type: "application/zip" },
    );
    fireEvent.change(screen.getByTestId("agent-package-file-input"), {
      target: { files: [file] },
    });

    expect(
      await screen.findByTestId("agent-package-import-plan"),
    ).toBeVisible();
    expect(screen.getByTestId("agent-package-empty-preview")).toBeVisible();
    expect(screen.queryByTestId("import-agent-card-agent")).toBeNull();
    expect(screen.queryByTestId("agent-package-blind-box-card")).toBeNull();
    expect(
      screen.getByTestId("agent-package-confirm-import-button"),
    ).toBeDisabled();
  });

  it("coerces object-valued scalar fields in preview cards, stripped plan items, checklist items, and blocked findings without throwing React Error #31", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;

    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/agents/import-package",
      () =>
        new Response(
          JSON.stringify({
            dry_run: true,
            package_kind: "linger-agent-bundle",
            manifest: [],
            available_computers: [readyComputer],
            plan: {
              stripped: [
                {
                  kind: { raw: "secret" },
                  name: { raw: "api_key" },
                  reason: { raw: "stripped" },
                },
                {
                  kind: "oauth",
                  name: "GitHub token",
                  reason: "Never exported",
                },
              ],
              warnings: [{ bad: true }, "Check credentials"],
            },
            agents: [
              {
                slug: "object-scalars-agent",
                agent_type: "general",
                conflict_detected: true,
                existing_agent_name: { nested: "existing" },
                effective_conflict_policy: "rename",
                runtime_resolution: {
                  status: "needs_setup",
                  match_kind: "needs_setup",
                  reason: { nested: "reason" },
                  suggested: [],
                },
                manifest: {
                  name: "Safe Display Agent",
                  tagline: { nested: "tagline" },
                  description: { nested: "description" },
                  avatar_key: { nested: "avatar" },
                  schedules_count: { bad: 1 },
                  mcp_servers_count: { bad: 2 },
                },
              },
              {
                slug: "array-manifest-item",
                agent_type: "general",
                conflict_detected: false,
                effective_conflict_policy: "rename",
                runtime_resolution: [],
                manifest: [],
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter initialEntries={[`/t/${tenantId}/settings/data`]}>
            <Routes>
              <Route
                element={<AgentPackageImportView tenantId={tenantId} />}
                path="/t/:tenantId/settings/data"
              />
            </Routes>
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const file = new File(
      [new Uint8Array([80, 75, 3, 4])],
      "object-scalars.linger-agent.zip",
      { type: "application/zip" },
    );
    fireEvent.change(screen.getByTestId("agent-package-file-input"), {
      target: { files: [file] },
    });

    expect(
      await screen.findByTestId("import-agent-card-object-scalars-agent"),
    ).toBeVisible();
    expect(
      screen.getByTestId("import-agent-card-array-manifest-item"),
    ).toBeVisible();
    expect(screen.getByText("Safe Display Agent")).toBeVisible();
    expect(screen.getByText("GitHub token")).toBeVisible();
    expect(screen.getByText("Check credentials")).toBeVisible();

    cleanup();

    const malformedCompleted = {
      dry_run: false,
      package_kind: "linger-agent",
      agents: [
        [],
        {
          slug: "completed-agent",
          imported_agent: {
            actor_id: "actor-1",
            name: { bad: "name" },
            action: "created",
          },
        },
      ],
      post_import_checklist: [
        [],
        {
          category: { bad: "cat" },
          severity: "action_required",
          title: { bad: "title" },
          detail: { bad: "detail" },
          agent_name: { bad: "agent" },
        },
        {
          category: "routine_enable",
          severity: "review",
          title: "Review schedules",
          detail: "Enable schedules when ready",
          agent_name: "Safe Display Agent",
        },
      ],
    } as unknown as AgentPackageImportResponse;

    render(
      <MemoryRouter>
        <AgentPackageImportCompleteView
          appliedPrefs={[]}
          completed={malformedCompleted}
          onReset={() => {}}
          tenantId={tenantId}
        />
      </MemoryRouter>,
    );
    expect(screen.getByTestId("agent-package-import-complete")).toBeVisible();
    expect(screen.getByText("Review schedules")).toBeVisible();

    cleanup();

    const malformedBlocked = {
      code: "SECRET_DETECTED",
      findings: [
        [],
        {
          file: { bad: "file" },
          line: { bad: 1 },
          column: { bad: 2 },
          rule: { bad: "rule" },
          severity: { bad: "high" },
          redacted_snippet: { bad: "snippet" },
        },
      ],
    } as unknown as AgentPackageBlockedResponse;

    render(
      <AgentPackageBlockedAlert mode="import" response={malformedBlocked} />,
    );
    expect(screen.getByTestId("agent-package-blocked-alert")).toBeVisible();
  });

  it("avoids prototype-chain lookups in runtimeDisplayLabel and renders __proto__ and constructor runtimes without crashing React", async () => {
    expect(runtimeDisplayLabel("__proto__")).toBe("__proto__");
    expect(runtimeDisplayLabel("constructor")).toBe("constructor");
    expect(runtimeDisplayLabel("toString")).toBe("toString");
    expect(runtimeDisplayLabel("valueOf")).toBe("valueOf");
    expect(runtimeDisplayLabel("claude")).toBe("Claude Code");

    const protoComputer: AgentPackageTargetComputer = {
      computer_id: "comp-proto",
      display_name: "Proto Host",
      status: "online",
      workspace_grants: [
        { grant_id: "grant-1", label: "Workspace", mode: "rw" },
      ],
      runtimes: [
        {
          type: "__proto__",
          status: "ready",
          default_model: "model-proto",
          models: ["model-proto"],
        },
        {
          type: "constructor",
          status: "ready",
          default_model: "model-ctor",
          models: ["model-ctor"],
        },
      ],
    };

    const resolved = resolveDraftForComputer([protoComputer], {
      computerId: "comp-proto",
      runtimeType: "__proto__",
    });
    expect(resolved.runtimeType).toBe("__proto__");

    const changes: Array<Record<string, unknown>> = [];
    render(
      <InlineRuntimeSelector
        computers={[protoComputer]}
        onChange={(next) => changes.push(next as Record<string, unknown>)}
        prefix="proto"
        value={resolved}
      />,
    );

    const harnessSelect = screen.getByRole("combobox", { name: "Runtime" });
    expect(harnessSelect).toHaveTextContent("__proto__");
    fireEvent.click(harnessSelect);
    const ctorOption = await screen.findByRole("option", {
      name: "constructor",
    });
    expect(() => fireEvent.click(ctorOption)).not.toThrow();
    expect(changes).toContainEqual(
      expect.objectContaining({
        runtimeType: "constructor",
        model: "model-ctor",
      }),
    );

    cleanup();

    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/agents/import-package",
      () =>
        new Response(
          JSON.stringify({
            dry_run: true,
            package_kind: "linger-agent",
            manifest: {
              name: "Proto Runtime Agent",
              description: "Prototype runtime type regression test",
            },
            available_computers: [protoComputer],
            agents: [
              {
                slug: "proto-runtime-agent",
                agent_type: "general",
                conflict_detected: false,
                effective_conflict_policy: "rename",
                runtime_resolution: {
                  status: "resolved",
                  match_kind: "exact",
                  computer_id: "comp-proto",
                  computer_name: "Proto Host",
                  workspace_grant_id: "grant-1",
                  runtime_type: "__proto__",
                  model: "model-proto",
                },
                manifest: {
                  name: "Proto Runtime Agent",
                  description: "Prototype runtime type regression test",
                },
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter initialEntries={[`/t/${tenantId}/settings/data`]}>
            <Routes>
              <Route
                element={<AgentPackageImportView tenantId={tenantId} />}
                path="/t/:tenantId/settings/data"
              />
            </Routes>
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const file = new File(
      [new Uint8Array([80, 75, 3, 4])],
      "proto-runtime.linger-agent.zip",
      { type: "application/zip" },
    );
    fireEvent.change(screen.getByTestId("agent-package-file-input"), {
      target: { files: [file] },
    });

    const card = await screen.findByTestId(
      "import-agent-card-proto-runtime-agent",
    );
    expect(card).toBeVisible();
    expect(card).toHaveTextContent("__proto__");
  });

  it("skips non-string runtime.type entries in InlineRuntimeSelector and guards non-string runtimeType in importAgentPackage", async () => {
    const mixedRuntimeComputer = {
      computer_id: "comp-mixed",
      display_name: "Mixed Host",
      status: "online",
      workspace_grants: [
        { grant_id: "grant-1", label: "Workspace", mode: "rw" },
      ],
      runtimes: [
        {
          type: 123 as unknown as string,
          status: "ready",
          default_model: "bad-model",
          models: ["bad-model"],
        },
        {
          type: "",
          status: "ready",
          default_model: "empty-model",
          models: ["empty-model"],
        },
        {
          type: "claude",
          status: "ready",
          default_model: "claude-sonnet-4-5",
          models: ["claude-sonnet-4-5"],
        },
      ],
    } satisfies AgentPackageTargetComputer;

    const resolved = resolveDraftForComputer([mixedRuntimeComputer], {});
    expect(resolved).toMatchObject({
      computerId: "comp-mixed",
      workspaceGrantId: "grant-1",
      runtimeType: "claude",
      model: "claude-sonnet-4-5",
    });

    render(
      <InlineRuntimeSelector
        computers={[mixedRuntimeComputer]}
        onChange={() => {}}
        prefix="mixed"
        value={resolved}
      />,
    );

    const harnessSelect = screen.getByRole("combobox", { name: "Runtime" });
    fireEvent.click(harnessSelect);
    const options = await screen.findAllByRole("option");
    expect(options).toHaveLength(1);
    expect(options[0]).toHaveTextContent("Claude Code");

    let capturedForm: FormData | undefined;
    const mockClient = {
      api: {
        POST: async (_path: string, opts: { body: FormData }) => {
          capturedForm = opts.body;
          return {
            data: { dry_run: true },
            response: new Response(null, { status: 200 }),
          };
        },
      },
    };
    const file = new File(["bytes"], "agent.linger-agent.zip", {
      type: "application/zip",
    });
    await expect(
      importAgentPackage(mockClient as never, "tenant-1", {
        file,
        dryRun: true,
        runtimeType: 123 as unknown as string,
        computerId: { bad: 1 } as unknown as string,
      }),
    ).resolves.toMatchObject({ blocked: false });
    expect(capturedForm?.get("runtime_type")).toBeNull();
    expect(capturedForm?.get("computer_id")).toBeNull();
  });

  it("guards non-string direct_room_id on the primary Start chatting button in AgentPackageImportCompleteView", () => {
    const onlyMalformedCompleted = {
      dry_run: false,
      package_kind: "linger-agent",
      agents: [
        {
          slug: "bad-room-agent",
          imported_agent: {
            actor_id: "actor-1",
            name: "Bad Room Agent",
            action: "created",
            direct_room_id: { bad: "room" },
          },
        },
      ],
    } as unknown as AgentPackageImportResponse;

    render(
      <MemoryRouter>
        <AgentPackageImportCompleteView
          appliedPrefs={[]}
          completed={onlyMalformedCompleted}
          onReset={() => {}}
          tenantId="tenant-1"
        />
      </MemoryRouter>,
    );

    expect(
      screen.queryByTestId("agent-package-start-chatting-primary"),
    ).toBeNull();

    cleanup();

    const mixedRoomsCompleted = {
      dry_run: false,
      package_kind: "linger-agent-bundle",
      agents: [
        {
          slug: "bad-room-agent",
          imported_agent: {
            actor_id: "actor-1",
            name: "Bad Room Agent",
            action: "created",
            direct_room_id: { bad: "room" },
          },
        },
        {
          slug: "good-room-agent",
          imported_agent: {
            actor_id: "actor-2",
            name: "Good Room Agent",
            action: "created",
            direct_room_id: "room-valid-1",
          },
        },
      ],
    } as unknown as AgentPackageImportResponse;

    render(
      <MemoryRouter initialEntries={["/t/tenant-1/settings/data"]}>
        <Routes>
          <Route
            element={
              <AgentPackageImportCompleteView
                appliedPrefs={[]}
                completed={mixedRoomsCompleted}
                onReset={() => {}}
                tenantId="tenant-1"
              />
            }
            path="/t/:tenantId/settings/data"
          />
          <Route
            element={<div data-testid="navigated-chat-room">Chat Ready</div>}
            path="/t/:tenantId/rooms/room-valid-1/chat"
          />
        </Routes>
      </MemoryRouter>,
    );

    const primaryButton = screen.getByTestId(
      "agent-package-start-chatting-primary",
    );
    fireEvent.click(primaryButton);
    expect(screen.getByTestId("navigated-chat-room")).toBeVisible();
  });

  it("blocks Confirm Import for malformed agents without a real submission slug and prevents non-ASCII slug-less collisions", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    let payloadMode:
      | "resolved-only"
      | "slugless-non-ascii"
      | "duplicate-slugs"
      | "real-slug-null-manifest" = "resolved-only";
    let commitCalls = 0;

    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/agents/import-package",
      ({ query }) => {
        const dryRun = query.get("dry_run") === "true";
        if (!dryRun) {
          commitCalls += 1;
          return new Response(
            JSON.stringify({
              dry_run: false,
              package_kind: "linger-agent",
              agents: [
                {
                  slug: "real-agent",
                  imported_agent: {
                    actor_id: "actor-real-1",
                    name: "real-agent",
                    action: "created",
                    direct_room_id: "room-real-1",
                  },
                },
              ],
            }),
            { status: 201, headers: { "content-type": "application/json" } },
          );
        }

        if (payloadMode === "resolved-only") {
          return new Response(
            JSON.stringify({
              dry_run: true,
              package_kind: "linger-agent",
              available_computers: [readyComputer],
              agents: [{ runtime_resolution: { status: "resolved" } }],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }

        if (payloadMode === "slugless-non-ascii") {
          return new Response(
            JSON.stringify({
              dry_run: true,
              package_kind: "linger-agent-bundle",
              available_computers: [readyComputer],
              agents: [
                {
                  manifest: { name: "\u52a9\u624b\u4e00" },
                  runtime_resolution: { status: "resolved" },
                },
                {
                  manifest: { name: "\u52a9\u624b\u4e8c" },
                  runtime_resolution: { status: "resolved" },
                },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }

        if (payloadMode === "duplicate-slugs") {
          return new Response(
            JSON.stringify({
              dry_run: true,
              package_kind: "linger-agent-bundle",
              available_computers: [readyComputer],
              agents: [
                {
                  slug: "dup-agent",
                  manifest: { name: "Duplicate One" },
                  runtime_resolution: { status: "resolved" },
                },
                {
                  slug: "dup-agent",
                  manifest: { name: "Duplicate Two" },
                  runtime_resolution: { status: "resolved" },
                },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }

        return new Response(
          JSON.stringify({
            dry_run: true,
            package_kind: "linger-agent",
            manifest: null,
            available_computers: [readyComputer],
            agents: [
              {
                slug: "real-agent",
                agent_type: "general",
                conflict_detected: false,
                effective_conflict_policy: "rename",
                manifest: null,
                runtime_resolution: {
                  status: "resolved",
                  match_kind: "exact",
                  computer_id: "comp-1",
                  computer_display_name: "Mac Studio",
                  workspace_grant_id: "grant-1",
                  runtime_type: "claude",
                  model: "claude-sonnet-4-5",
                },
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter initialEntries={[`/t/${tenantId}/settings/data`]}>
            <Routes>
              <Route
                element={<AgentPackageImportView tenantId={tenantId} />}
                path="/t/:tenantId/settings/data"
              />
            </Routes>
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const fileInput = screen.getByTestId("agent-package-file-input");

    // (a) Malformed entry with only runtime_resolution: { status: "resolved" } must block Confirm Import.
    payloadMode = "resolved-only";
    fireEvent.change(fileInput, {
      target: {
        files: [
          new File([new Uint8Array([80, 75, 3, 4])], "a.linger-agent.zip", {
            type: "application/zip",
          }),
        ],
      },
    });
    expect(
      await screen.findByTestId("agent-package-invalid-agents-notice"),
    ).toBeVisible();
    expect(
      screen.getByTestId("agent-package-confirm-import-button"),
    ).toBeDisabled();

    // (b) Two slug-less non-ASCII agents must keep distinct UI keys/drafts and stay blocked.
    payloadMode = "slugless-non-ascii";
    fireEvent.change(fileInput, {
      target: {
        files: [
          new File([new Uint8Array([80, 75, 3, 4])], "b.linger-agent.zip", {
            type: "application/zip",
          }),
        ],
      },
    });
    const card1 = await screen.findByTestId("import-agent-card-agent-1");
    const card2 = screen.getByTestId("import-agent-card-agent-2");
    expect(card1).toHaveTextContent("\u52a9\u624b\u4e00");
    expect(card2).toHaveTextContent("\u52a9\u624b\u4e8c");
    const nameInputs =
      screen.getAllByPlaceholderText<HTMLInputElement>("Keep package name");
    expect(nameInputs).toHaveLength(2);
    fireEvent.change(nameInputs[0]!, { target: { value: "First Custom" } });
    expect(nameInputs[0]!.value).toBe("First Custom");
    expect(nameInputs[1]!.value).toBe("");
    expect(
      screen.getByTestId("agent-package-invalid-agents-notice"),
    ).toBeVisible();
    expect(
      screen.getByTestId("agent-package-confirm-import-button"),
    ).toBeDisabled();

    // Duplicate real slugs in a bundle must also remain distinct in UI and stay blocked.
    payloadMode = "duplicate-slugs";
    fireEvent.change(fileInput, {
      target: {
        files: [
          new File([new Uint8Array([80, 75, 3, 4])], "dup.linger-agent.zip", {
            type: "application/zip",
          }),
        ],
      },
    });
    expect(
      await screen.findByTestId("import-agent-card-dup-agent"),
    ).toBeVisible();
    expect(screen.getByTestId("import-agent-card-dup-agent-2")).toBeVisible();
    expect(
      screen.getByTestId("agent-package-confirm-import-button"),
    ).toBeDisabled();

    // (c) Valid real-slug agent with empty/null manifest still renders and imports cleanly.
    payloadMode = "real-slug-null-manifest";
    fireEvent.change(fileInput, {
      target: {
        files: [
          new File([new Uint8Array([80, 75, 3, 4])], "real.linger-agent.zip", {
            type: "application/zip",
          }),
        ],
      },
    });
    const realCard = await screen.findByTestId("import-agent-card-real-agent");
    expect(realCard).toBeVisible();
    expect(
      screen.queryByTestId("agent-package-invalid-agents-notice"),
    ).toBeNull();
    const confirmBtn = screen.getByTestId(
      "agent-package-confirm-import-button",
    );
    expect(confirmBtn).toBeEnabled();
    fireEvent.click(confirmBtn);
    expect(
      await screen.findByTestId("agent-package-import-complete"),
    ).toBeVisible();
    expect(commitCalls).toBe(1);
  });

  it("rejects non-boolean workspace_preview flags and invalid numeric counts instead of enabling Confirm Import", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    let caseIndex = 0;

    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/agents/import-package",
      () => {
        caseIndex += 1;
        if (caseIndex === 1) {
          return new Response(
            JSON.stringify({
              dry_run: true,
              package_kind: "linger-agent-bundle",
              agents: [],
              workspace_preview: {
                has_personal_profile: "false",
                has_user_memory: 1,
                has_my_rules: "false",
                my_rules_count: "3",
                has_account_profile: "true",
                has_voice_settings: {},
                system_model_routes_count: -2,
                has_privacy_router: [],
                has_client_preferences: "0",
                shared_mcps_count: 1.5,
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return {
          dry_run: true,
          package_kind: "linger-agent-bundle",
          agents: [],
          workspace_preview: {
            has_personal_profile: false,
            has_user_memory: false,
            has_my_rules: "false",
            my_rules_count: Number.NaN,
            has_account_profile: false,
            has_voice_settings: false,
            system_model_routes_count: Number.POSITIVE_INFINITY,
            has_privacy_router: false,
            has_client_preferences: false,
            shared_mcps_count: -1,
          },
        };
      },
    );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter initialEntries={[`/t/${tenantId}/settings/data`]}>
            <Routes>
              <Route
                element={<AgentPackageImportView tenantId={tenantId} />}
                path="/t/:tenantId/settings/data"
              />
            </Routes>
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const fileInput = screen.getByTestId("agent-package-file-input");

    fireEvent.change(fileInput, {
      target: {
        files: [
          new File([new Uint8Array([80, 75, 3, 4])], "ws-1.linger-agent.zip", {
            type: "application/zip",
          }),
        ],
      },
    });

    expect(
      await screen.findByTestId("agent-package-empty-preview"),
    ).toBeVisible();
    expect(screen.queryByTestId("agent-package-workspace-preview")).toBeNull();
    expect(screen.queryByTestId("import-workspace-rules-checkbox")).toBeNull();
    expect(
      screen.getByTestId("agent-package-confirm-import-button"),
    ).toBeDisabled();

    fireEvent.change(fileInput, {
      target: {
        files: [
          new File([new Uint8Array([80, 75, 3, 4])], "ws-2.linger-agent.zip", {
            type: "application/zip",
          }),
        ],
      },
    });

    expect(
      await screen.findByTestId("agent-package-empty-preview"),
    ).toBeVisible();
    expect(screen.queryByTestId("import-workspace-rules-checkbox")).toBeNull();
    expect(
      screen.getByTestId("agent-package-confirm-import-button"),
    ).toBeDisabled();
  });

  it("filters blank runtime types, blank models, and ID-less authorizations from readiness and selector resolution", () => {
    const malformedComputers = [
      {
        computer_id: "   ",
        display_name: "Blank ID Host",
        status: "online",
        workspace_grants: [
          { grant_id: "grant-1", label: "Work", mode: "read_write" },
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
      {
        computer_id: "comp-blank-grants",
        display_name: "No Valid Grant",
        status: "online",
        workspace_grants: [
          { grant_id: "   ", label: "Blank Grant", mode: "read_write" },
          {} as unknown as AgentPackageTargetComputer["workspace_grants"][number],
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
      {
        computer_id: "comp-blank-runtimes",
        display_name: "Blank Runtime & Models",
        status: "online",
        workspace_grants: [
          { grant_id: "grant-valid", label: "Work", mode: "read_write" },
        ],
        runtimes: [
          {
            type: "   ",
            status: "ready",
            default_model: "claude-sonnet-4-5",
            models: ["claude-sonnet-4-5"],
          },
          {
            type: "claude",
            status: "ready",
            default_model: "   ",
            models: ["", "   "],
          },
        ],
      },
    ] as unknown as AgentPackageTargetComputer[];

    expect(hasReadyComputerRuntime(malformedComputers)).toBe(false);

    const resolvedMalformed = resolveDraftForComputer(malformedComputers, {});
    expect(resolvedMalformed.workspaceGrantId).toBeUndefined();

    const resolvedWithReady = resolveDraftForComputer(
      [...malformedComputers, readyComputer],
      {},
    );
    expect(resolvedWithReady).toEqual({
      computerId: "comp-1",
      workspaceGrantId: "grant-1",
      runtimeType: "claude",
      model: "claude-sonnet-4-5",
      reasoningEffort: undefined,
    });
    expect(
      hasReadyComputerRuntime([...malformedComputers, readyComputer]),
    ).toBe(true);
  });

  it("handles zero-agent Workspace Backup bundles with omitted or null agents and rejects malformed non-array bundle agents", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    let mode: "omitted" | "null" | "string" | "object" = "omitted";
    let commitCalls = 0;

    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/agents/import-package",
      ({ query }) => {
        const dryRun = query.get("dry_run") === "true";
        if (!dryRun) {
          commitCalls += 1;
          return new Response(
            JSON.stringify({
              dry_run: false,
              package_kind: "linger-agent-bundle",
              workspace_import: {
                personal_profile_action: "merged",
                my_rules_action: "merged",
              },
              post_import_checklist: [],
            }),
            { status: 201, headers: { "content-type": "application/json" } },
          );
        }
        const base: Record<string, unknown> = {
          dry_run: true,
          package_kind: "linger-agent-bundle",
          schema_version: "2.0",
          manifest: {
            schema_version: "2.0",
            package_kind: "linger-agent-bundle",
            name: "Workspace Backup",
          },
          available_computers: [],
          workspace_preview: {
            has_personal_profile: true,
            has_my_rules: true,
            my_rules_count: 2,
          },
        };
        if (mode === "null") {
          base.agents = null;
        } else if (mode === "string") {
          base.agents = "bad";
        } else if (mode === "object") {
          base.agents = { invalid: true };
        }
        return new Response(JSON.stringify(base), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter initialEntries={[`/t/${tenantId}/settings/data`]}>
            <Routes>
              <Route
                element={<AgentPackageImportView tenantId={tenantId} />}
                path="/t/:tenantId/settings/data"
              />
            </Routes>
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const fileInput = screen.getByTestId("agent-package-file-input");

    // 1. Omitted agents (undefined) on Workspace Backup bundle -> 0 agent cards, Confirm Import enabled.
    mode = "omitted";
    fireEvent.change(fileInput, {
      target: {
        files: [
          new File([new Uint8Array([80, 75, 3, 4])], "ws-omitted.zip", {
            type: "application/zip",
          }),
        ],
      },
    });
    expect(
      await screen.findByTestId("agent-package-workspace-preview"),
    ).toBeVisible();
    expect(
      document.querySelectorAll('[data-testid^="import-agent-card-"]'),
    ).toHaveLength(0);
    expect(screen.queryByTestId("agent-package-needs-setup-banner")).toBeNull();
    expect(
      screen.queryByTestId("agent-package-invalid-agents-notice"),
    ).toBeNull();
    expect(
      screen.getByTestId("agent-package-confirm-import-button"),
    ).toBeEnabled();

    // 2. Explicit agents: null on Workspace Backup bundle -> 0 agent cards, Confirm Import enabled and commits.
    mode = "null";
    fireEvent.change(fileInput, {
      target: {
        files: [
          new File([new Uint8Array([80, 75, 3, 4])], "ws-null.zip", {
            type: "application/zip",
          }),
        ],
      },
    });
    expect(
      await screen.findByTestId("agent-package-workspace-preview"),
    ).toBeVisible();
    expect(
      document.querySelectorAll('[data-testid^="import-agent-card-"]'),
    ).toHaveLength(0);
    expect(
      screen.queryByTestId("agent-package-invalid-agents-notice"),
    ).toBeNull();
    const confirmBtn = screen.getByTestId(
      "agent-package-confirm-import-button",
    );
    expect(confirmBtn).toBeEnabled();

    // 3. Malformed non-array agents ("bad" and {}) on a bundle flag invalid agents and disable Confirm Import.
    mode = "string";
    fireEvent.change(fileInput, {
      target: {
        files: [
          new File([new Uint8Array([80, 75, 3, 4])], "ws-bad-str.zip", {
            type: "application/zip",
          }),
        ],
      },
    });
    expect(
      await screen.findByTestId("agent-package-invalid-agents-notice"),
    ).toBeVisible();
    expect(
      document.querySelectorAll('[data-testid^="import-agent-card-"]'),
    ).toHaveLength(0);
    expect(
      screen.getByTestId("agent-package-confirm-import-button"),
    ).toBeDisabled();

    mode = "object";
    fireEvent.change(fileInput, {
      target: {
        files: [
          new File([new Uint8Array([80, 75, 3, 4])], "ws-bad-obj.zip", {
            type: "application/zip",
          }),
        ],
      },
    });
    expect(
      await screen.findByTestId("agent-package-invalid-agents-notice"),
    ).toBeVisible();
    expect(
      document.querySelectorAll('[data-testid^="import-agent-card-"]'),
    ).toHaveLength(0);
    expect(
      screen.getByTestId("agent-package-confirm-import-button"),
    ).toBeDisabled();

    // Confirm valid null-agents bundle actually completes import.
    mode = "null";
    fireEvent.change(fileInput, {
      target: {
        files: [
          new File([new Uint8Array([80, 75, 3, 4])], "ws-commit.zip", {
            type: "application/zip",
          }),
        ],
      },
    });
    const enabledConfirmBtn = await screen.findByTestId(
      "agent-package-confirm-import-button",
    );
    await waitFor(() => {
      expect(enabledConfirmBtn).toBeEnabled();
    });
    fireEvent.click(enabledConfirmBtn);
    expect(
      await screen.findByTestId("agent-package-import-complete"),
    ).toBeVisible();
    expect(commitCalls).toBe(1);
  });

  it("renders valid cards while blocking Confirm Import when response.agents mixes null with valid agents", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    let commitCalls = 0;

    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/agents/import-package",
      ({ query }) => {
        if (query.get("dry_run") !== "true") {
          commitCalls += 1;
          return new Response(JSON.stringify({}), {
            status: 201,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response(
          JSON.stringify({
            dry_run: true,
            package_kind: "linger-agent-bundle",
            available_computers: [readyComputer],
            agents: [
              null,
              {
                slug: "valid-resolved-agent",
                agent_type: "general",
                conflict_detected: false,
                effective_conflict_policy: "rename",
                manifest: {
                  name: "Valid Resolved Agent",
                  agent_type: "general",
                },
                runtime_resolution: {
                  status: "resolved",
                  match_kind: "exact",
                  computer_id: "comp-1",
                  computer_display_name: "Mac Studio",
                  workspace_grant_id: "grant-1",
                  runtime_type: "claude",
                  model: "claude-sonnet-4-5",
                },
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter initialEntries={[`/t/${tenantId}/settings/data`]}>
            <Routes>
              <Route
                element={<AgentPackageImportView tenantId={tenantId} />}
                path="/t/:tenantId/settings/data"
              />
            </Routes>
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    fireEvent.change(screen.getByTestId("agent-package-file-input"), {
      target: {
        files: [
          new File([new Uint8Array([80, 75, 3, 4])], "mixed-null.zip", {
            type: "application/zip",
          }),
        ],
      },
    });

    expect(
      await screen.findByTestId("import-agent-card-valid-resolved-agent"),
    ).toBeVisible();
    expect(
      screen.getByTestId("agent-package-invalid-agents-notice"),
    ).toBeVisible();
    const confirmBtn = screen.getByTestId(
      "agent-package-confirm-import-button",
    );
    expect(confirmBtn).toBeDisabled();
    fireEvent.click(confirmBtn);
    expect(commitCalls).toBe(0);
  });

  it("does not cross-contaminate drafts across Re-check when a synthetic uiKey collides with a real slug", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    let dryRunStep = 0;

    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/agents/import-package",
      () => {
        dryRunStep += 1;
        if (dryRunStep === 1) {
          return new Response(
            JSON.stringify({
              dry_run: true,
              package_kind: "linger-agent-bundle",
              available_computers: [],
              agents: [
                {
                  manifest: { name: "Alpha" },
                  runtime_resolution: {
                    status: "needs_setup",
                    match_kind: "needs_setup",
                  },
                },
                {
                  manifest: { name: "Agent 1" },
                  runtime_resolution: {
                    status: "needs_setup",
                    match_kind: "needs_setup",
                  },
                },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (dryRunStep === 2) {
          return new Response(
            JSON.stringify({
              dry_run: true,
              package_kind: "linger-agent-bundle",
              available_computers: [],
              agents: [
                {
                  slug: "alpha",
                  manifest: { name: "Alpha" },
                  runtime_resolution: {
                    status: "needs_setup",
                    match_kind: "needs_setup",
                  },
                },
                {
                  slug: "agent-1",
                  manifest: { name: "Agent 1" },
                  runtime_resolution: {
                    status: "needs_setup",
                    match_kind: "needs_setup",
                  },
                },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({
            dry_run: true,
            package_kind: "linger-agent-bundle",
            available_computers: [readyComputer],
            agents: [
              {
                slug: "alpha",
                manifest: { name: "Alpha" },
                runtime_resolution: {
                  status: "resolved",
                  match_kind: "exact",
                  computer_id: "comp-1",
                  computer_display_name: "Mac Studio",
                  workspace_grant_id: "grant-1",
                  runtime_type: "claude",
                  model: "claude-sonnet-4-5",
                },
              },
              {
                slug: "agent-1",
                manifest: { name: "Agent 1" },
                runtime_resolution: {
                  status: "resolved",
                  match_kind: "exact",
                  computer_id: "comp-1",
                  computer_display_name: "Mac Studio",
                  workspace_grant_id: "grant-1",
                  runtime_type: "claude",
                  model: "claude-sonnet-4-5",
                },
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter initialEntries={[`/t/${tenantId}/settings/data`]}>
            <Routes>
              <Route
                element={<AgentPackageImportView tenantId={tenantId} />}
                path="/t/:tenantId/settings/data"
              />
            </Routes>
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    fireEvent.change(screen.getByTestId("agent-package-file-input"), {
      target: {
        files: [
          new File([new Uint8Array([80, 75, 3, 4])], "recheck-collision.zip", {
            type: "application/zip",
          }),
        ],
      },
    });

    const syntheticAlphaCard = await screen.findByTestId(
      "import-agent-card-agent-1",
    );
    expect(syntheticAlphaCard).toHaveTextContent("Alpha");

    const alphaInput = syntheticAlphaCard.querySelector<HTMLInputElement>(
      'input[placeholder="Keep package name"]',
    );
    expect(alphaInput).not.toBeNull();
    fireEvent.change(alphaInput!, { target: { value: "Alpha Renamed" } });
    expect(alphaInput!.value).toBe("Alpha Renamed");

    // Re-check returns real slugs "alpha" and "agent-1".
    fireEvent.click(screen.getByRole("button", { name: "Re-check computers" }));

    const realAlphaCard = await screen.findByTestId("import-agent-card-alpha");
    const realAgent1Card = screen.getByTestId("import-agent-card-agent-1");
    expect(realAlphaCard).toHaveTextContent("Alpha");
    expect(realAgent1Card).toHaveTextContent("Agent 1");

    const realAlphaInput = realAlphaCard.querySelector<HTMLInputElement>(
      'input[placeholder="Keep package name"]',
    );
    const realAgent1Input = realAgent1Card.querySelector<HTMLInputElement>(
      'input[placeholder="Keep package name"]',
    );
    expect(realAlphaInput!.value).toBe("");
    expect(realAgent1Input!.value).toBe("");

    // Now edit real-slug "agent-1" and Re-check again: unique real slug drafts DO carry over.
    fireEvent.change(realAgent1Input!, {
      target: { value: "Agent One Preserved" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Re-check computers" }));

    await waitFor(() => {
      expect(
        screen.queryByTestId("agent-package-needs-setup-banner"),
      ).toBeNull();
    });
    const preservedInput = screen
      .getByTestId("import-agent-card-agent-1")
      .querySelector<HTMLInputElement>(
        'input[placeholder="Keep package name"]',
      );
    expect(preservedInput!.value).toBe("Agent One Preserved");
  });

  it("submits explicit false in FormData for hidden or malformed workspace sections", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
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
    let submittedFields: Record<string, string> | null = null;

    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/agents/import-package",
      ({ query }) => {
        const fields = currentFormFields;
        currentFormFields = {};
        if (query.get("dry_run") === "true") {
          return new Response(
            JSON.stringify({
              dry_run: true,
              package_kind: "linger-agent-bundle",
              agents: [],
              workspace_preview: {
                has_personal_profile: true,
                has_my_rules: "false",
                my_rules_count: 0,
                has_account_profile: false,
                has_voice_settings: false,
                system_model_routes_count: 0,
                has_privacy_router: false,
                has_client_preferences: false,
                shared_mcps_count: 0,
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        submittedFields = fields;
        return new Response(
          JSON.stringify({
            dry_run: false,
            package_kind: "linger-agent-bundle",
            workspace_import: {
              personal_profile_action: "merged",
            },
            post_import_checklist: [],
          }),
          { status: 201, headers: { "content-type": "application/json" } },
        );
      },
    );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter initialEntries={[`/t/${tenantId}/settings/data`]}>
            <Routes>
              <Route
                element={<AgentPackageImportView tenantId={tenantId} />}
                path="/t/:tenantId/settings/data"
              />
            </Routes>
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    fireEvent.change(screen.getByTestId("agent-package-file-input"), {
      target: {
        files: [
          new File([new Uint8Array([80, 75, 3, 4])], "mixed-ws.zip", {
            type: "application/zip",
          }),
        ],
      },
    });

    expect(
      await screen.findByTestId("import-workspace-profile-checkbox"),
    ).toBeVisible();
    expect(screen.queryByTestId("import-workspace-rules-checkbox")).toBeNull();
    expect(
      screen.queryByTestId("import-workspace-settings-checkbox"),
    ).toBeNull();

    fireEvent.click(screen.getByTestId("agent-package-confirm-import-button"));
    expect(
      await screen.findByTestId("agent-package-import-complete"),
    ).toBeVisible();
    expect(submittedFields).toMatchObject({
      import_personal_profile: "true",
      import_my_rules: "false",
      import_account_settings: "false",
    });
  });

  it("ignores default_model when filtered runtime models are blank or do not include default_model", async () => {
    const blankModelsComputer: AgentPackageTargetComputer = {
      computer_id: "comp-blank-models",
      display_name: "Blank Models Host",
      status: "online",
      workspace_grants: [
        { grant_id: "grant-1", label: "Work", mode: "read_write" },
      ],
      runtimes: [
        {
          type: "claude",
          status: "ready",
          default_model: "claude-sonnet-4-5",
          models: ["", "   "],
        },
      ],
    };

    const resolvedBlank = resolveDraftForComputer([blankModelsComputer], {});
    expect(resolvedBlank.model).toBeUndefined();
    expect(isCompleteRuntimeDraft(resolvedBlank)).toBe(false);

    const mismatchedDefaultComputer: AgentPackageTargetComputer = {
      computer_id: "comp-mismatch",
      display_name: "Mismatch Host",
      status: "online",
      workspace_grants: [
        { grant_id: "grant-1", label: "Work", mode: "read_write" },
      ],
      runtimes: [
        {
          type: "claude",
          status: "ready",
          default_model: "stale-unlisted-model",
          models: ["claude-sonnet-4-5", "claude-opus-4-1"],
        },
        {
          type: "codex",
          status: "ready",
          default_model: "gpt-5-codex",
          models: ["", "   "],
        },
      ],
    };

    const resolvedMismatch = resolveDraftForComputer(
      [mismatchedDefaultComputer],
      {},
    );
    expect(resolvedMismatch.model).toBe("claude-sonnet-4-5");

    const changes: Array<{ runtimeType?: string; model?: string }> = [];
    render(
      <InlineRuntimeSelector
        computers={[mismatchedDefaultComputer]}
        onChange={(next) => {
          changes.push({ runtimeType: next.runtimeType, model: next.model });
        }}
        prefix="blank-default-check"
        value={resolvedMismatch}
      />,
    );

    const harnessSelect = screen.getByRole("combobox", { name: "Runtime" });
    fireEvent.click(harnessSelect);
    const codexOption = await screen.findByRole("option", { name: /Codex/i });
    fireEvent.click(codexOption);

    expect(changes).toContainEqual({
      runtimeType: "codex",
      model: undefined,
    });
  });

  it("normalizes raw NaN, Infinity, negative numbers, floats, and numeric strings in normalizeWorkspacePreview", () => {
    const invalid = normalizeWorkspacePreview({
      has_personal_profile: "false" as unknown as boolean,
      has_user_memory: 1 as unknown as boolean,
      has_my_rules: "true" as unknown as boolean,
      my_rules_count: Number.NaN,
      has_account_profile: {} as unknown as boolean,
      has_voice_settings: [] as unknown as boolean,
      system_model_routes_count: Number.POSITIVE_INFINITY,
      has_privacy_router: null as unknown as boolean,
      has_client_preferences: undefined as unknown as boolean,
      shared_mcps_count: Number.NEGATIVE_INFINITY,
    });
    expect(invalid).toEqual({
      hasPersonalProfile: false,
      hasUserMemory: false,
      hasMyRules: false,
      myRulesCount: 0,
      hasAccountProfile: false,
      hasVoiceSettings: false,
      systemModelRoutesCount: 0,
      hasPrivacyRouter: false,
      hasClientPreferences: false,
      sharedMcpsCount: 0,
      hasPersonalSection: false,
      hasMyRulesSection: false,
      hasAccountSettingsSection: false,
      hasAnyContent: false,
    });

    const invalidNumericShapes = normalizeWorkspacePreview({
      has_personal_profile: false,
      has_user_memory: false,
      has_my_rules: false,
      my_rules_count: -3,
      has_account_profile: false,
      has_voice_settings: false,
      system_model_routes_count: 1.5,
      has_privacy_router: false,
      has_client_preferences: false,
      shared_mcps_count: "4" as unknown as number,
    });
    expect(invalidNumericShapes).toMatchObject({
      myRulesCount: 0,
      systemModelRoutesCount: 0,
      sharedMcpsCount: 0,
      hasMyRulesSection: false,
      hasAccountSettingsSection: false,
      hasAnyContent: false,
    });

    const valid = normalizeWorkspacePreview({
      has_personal_profile: true,
      has_user_memory: false,
      has_my_rules: false,
      my_rules_count: 3,
      has_account_profile: false,
      has_voice_settings: false,
      system_model_routes_count: 0,
      has_privacy_router: false,
      has_client_preferences: false,
      shared_mcps_count: 2,
    });
    expect(valid).toMatchObject({
      hasPersonalProfile: true,
      hasPersonalSection: true,
      myRulesCount: 3,
      hasMyRulesSection: true,
      sharedMcpsCount: 2,
      hasAccountSettingsSection: true,
      hasAnyContent: true,
    });

    expect(normalizeWorkspacePreview(null)).toBeNull();
    expect(normalizeWorkspacePreview(undefined)).toBeNull();
  });
});
