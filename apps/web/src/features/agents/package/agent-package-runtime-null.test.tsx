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
});
