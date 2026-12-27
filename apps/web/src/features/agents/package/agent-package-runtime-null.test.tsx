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
import { afterEach, describe, expect, it } from "vitest";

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
import { AgentPackageImportView } from "./agent-package-import-view";
import {
  InlineRuntimeSelector,
  resolveDraftForComputer,
  runtimeDisplayLabel,
} from "./agent-package-runtime-selector";

afterEach(() => {
  cleanup();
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
});
