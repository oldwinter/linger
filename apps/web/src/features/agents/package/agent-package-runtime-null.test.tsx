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

import type {
  AgentPackageImportAgentItem,
  AgentPackageTargetComputer,
} from "./agent-package-api";
import { AgentPackageImportAgentCard } from "./agent-package-import-agent-card";
import { AgentPackageImportView } from "./agent-package-import-view";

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
});
