import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  render,
  renderHook,
  screen,
  waitFor,
} from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { LocalModelsView } from "@/features/local-models/local-models-queries";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubTeamMdDocument,
  TeamHubTenantAgent,
  TeamHubWorkItem,
} from "@/features/teamhub/teamhub-types";
import { resetLanguageForTest, setLanguage, translate } from "@/i18n/language";
import { seedTeamMd } from "@/test/teamhub-seed";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import {
  describeMoveTarget,
  findReadyRuntime,
  findWritableGrant,
  type LocalComputer,
  moveTargetOptions,
  resolveModelOnRuntime,
} from "../members/agent-move-target";
import { EditAgentRuntimeDialog } from "../members/edit-agent-runtime-dialog";
import { localPiModelMap } from "../members/runtime-setting-rows";
import { useAgentMoveTarget } from "../members/use-agent-move-target";
import { QuickCreateLocalAgentDialog } from "../quick-create-local-agent-dialog";
import { RoomChromeProvider } from "../room-connectivity";
import {
  CollaborationGraph,
  CollaborationPanel,
} from "../task-sidebar/collaboration-panel";
import { formatFireStatus } from "../task-sidebar/reminders-panel";
import { layoutTeamGraph, teamEdges } from "../task-sidebar/team-graph";
import { buildLiveTopologyGraph } from "./live-topology-model";

afterEach(() => {
  cleanup();
  resetLanguageForTest();
});

const sampleAgent = {
  actor: {
    id: "actor_agent",
    tenant_id: "tenant-1",
    kind: "agent",
    display_name: "Nova",
  },
  runtime: {
    model: "pi-model-1",
    placement: {
      type: "local",
      computer_id: "comp_1",
      runtime_type: "pi",
      workspace_grant_id: "grant_1",
    },
  },
} as unknown as TeamHubTenantAgent;

const nilRuntimesComputer = {
  computer_id: "comp_1",
  display_name: "Studio Mac",
  platform: "darwin",
  status: "online",
  upgrade_required: false,
  workspace_grants: null,
  runtimes: null,
} as unknown as LocalComputer;

const nilModelsComputer = {
  computer_id: "comp_2",
  display_name: "Mini Mac",
  platform: "darwin",
  status: "online",
  upgrade_required: false,
  workspace_grants: [
    { grant_id: "grant_2", label: "Workspace", mode: "workspace-write" },
  ],
  runtimes: [
    {
      type: "pi",
      status: "ready",
      models: null,
    },
  ],
} as unknown as LocalComputer;

describe("Collaboration, live topology, agent runtime & reminders nil guards (#595)", () => {
  it("guards members: null and receive_from/report_to: null in teamEdges and layoutTeamGraph", () => {
    const nullMembersDoc = {
      ...structuredClone(seedTeamMd),
      orchestrator: {
        ...seedTeamMd.orchestrator,
        receive_from: null as unknown as string[],
        report_to: null as unknown as string[],
      },
      members: null as unknown as TeamHubTeamMdDocument["members"],
    };

    expect(teamEdges(nullMembersDoc)).toEqual([]);
    const graph = layoutTeamGraph(nullMembersDoc, 360);
    expect(graph.nodes).toHaveLength(1);
    expect(graph.paths).toEqual([]);
  });

  it("renders CollaborationPanel safely when team-md returns members: null", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const roomId = runtime.seed.rooms[0]!.id;
    runtime.server.on("GET", "/v0/rooms/{roomId}/team-md", () => ({
      ...structuredClone(seedTeamMd),
      orchestrator: {
        ...seedTeamMd.orchestrator,
        receive_from: null,
        report_to: null,
      },
      members: null,
    }));

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <RoomChromeProvider
              value={{
                focusPanelMessageId: null,
                insertComposerDraft: vi.fn(),
                lastAppliedRoomSeq: 0,
                messagePresentations: {},
                openPanelTab: vi.fn(),
                openProfile: vi.fn(),
                recordMessagePresentation: vi.fn(),
                status: "connected",
              }}
            >
              <CollaborationPanel
                actors={[]}
                hidden={false}
                roomId={roomId}
                tenantId={tenantId}
              />
            </RoomChromeProvider>
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(await screen.findByText("1 Agent")).toBeVisible();
  });

  it("does not expose raw {revision} placeholder in zh-CN or en when team-md revision is missing", async () => {
    const docWithoutRevision = {
      ...structuredClone(seedTeamMd),
      revision: undefined as unknown as number,
    };

    await setLanguage("zh-CN");
    const { container } = render(
      <CollaborationGraph actors={[]} document={docWithoutRevision} />,
    );
    expect(container.textContent).not.toContain("{revision}");
    expect(container.textContent).toContain("team.md");
  });

  it("guards workItem.assignees: null, missing actor, external_links: null, and document.members: null in buildLiveTopologyGraph", () => {
    const doc = {
      ...structuredClone(seedTeamMd),
      members: null as unknown as TeamHubTeamMdDocument["members"],
    };
    const items = [
      {
        id: "wi_1",
        title: "Null assignees task",
        state: "in_progress",
        assignees: null,
        external_links: null,
      },
      {
        id: "wi_2",
        title: "Missing actor entry",
        state: "in_progress",
        assignees: [{ actor: null }],
        external_links: [],
      },
    ] as unknown as TeamHubWorkItem[];

    const graph = buildLiveTopologyGraph({
      document: doc,
      actors: [],
      runStatuses: [],
      backgroundTasks: [],
      workItems: items,
      roomId: "room_1",
      width: 480,
    });

    const coordinator = graph.nodes.find((node) => node.isCoordinator);
    expect(coordinator).toBeDefined();
    expect(coordinator?.activeTaskCount).toBe(2);
  });

  it("guards computer.runtimes: null, workspace_grants: null, and runtime.models: null in agent-move-target helpers and hook", () => {
    expect(findWritableGrant(nilRuntimesComputer)).toBeUndefined();
    expect(findReadyRuntime(nilRuntimesComputer, "pi")).toBeUndefined();
    expect(
      resolveModelOnRuntime(sampleAgent, nilModelsComputer.runtimes[0]!),
    ).toEqual({ model: "", reasoningEffort: undefined });
    expect(
      moveTargetOptions(sampleAgent, [nilRuntimesComputer, nilModelsComputer]),
    ).toEqual([]);

    const target = {
      computerId: "comp_1",
      model: "pi-model-1",
      runtimeType: "pi" as const,
      workspaceGrantId: "grant_1",
    };
    expect(() =>
      describeMoveTarget(sampleAgent, target, nilRuntimesComputer),
    ).not.toThrow();
    expect(() =>
      describeMoveTarget(sampleAgent, target, nilModelsComputer),
    ).not.toThrow();

    const { result } = renderHook(() =>
      useAgentMoveTarget(sampleAgent, [nilRuntimesComputer, nilModelsComputer]),
    );
    expect(result.current.modelOptions).toEqual([]);

    expect(
      localPiModelMap({
        available: true,
        models: null,
      } as unknown as LocalModelsView).size,
    ).toBe(0);
  });

  it("renders EditAgentRuntimeDialog and QuickCreateLocalAgentDialog safely with nil runtimes and nil models", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const listTenantLocalComputers = vi.fn(async () => ({
      items: [nilRuntimesComputer, nilModelsComputer],
    }));
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/local-models",
      () => ({
        available: true,
        models: null,
      }),
    );
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <EditAgentRuntimeDialog
              client={{
                api: runtime.client.api,
                listTenantLocalComputers,
              }}
              isPending={false}
              onClose={vi.fn()}
              onSave={vi.fn()}
              registration={sampleAgent}
              tenantId={tenantId}
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(listTenantLocalComputers).toHaveBeenCalled();
    });
    expect(screen.getByRole("dialog")).toBeVisible();

    cleanup();
    const runtime2 = createTestTeamHubRuntime();
    runtime2.server.on("GET", "/v0/tenants/{tenantId}/local-computers", () => ({
      items: [nilRuntimesComputer, nilModelsComputer],
    }));
    runtime2.server.on("GET", "/v0/tenants/{tenantId}/agent-templates", () => ({
      items: null,
    }));
    render(
      <QueryClientProvider
        client={
          new QueryClient({ defaultOptions: { queries: { retry: false } } })
        }
      >
        <TeamHubRuntimeProvider runtime={runtime2}>
          <MemoryRouter>
            <QuickCreateLocalAgentDialog
              onClose={vi.fn()}
              tenantId={tenantId}
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(await screen.findByRole("dialog")).toBeVisible();
  });

  it("returns raw status string for unknown last_fire_status values in formatFireStatus", () => {
    const formatted = formatFireStatus(
      "skipped_quota" as unknown as Parameters<typeof formatFireStatus>[0],
      translate,
    );
    expect(formatted).toBe("skipped_quota");
  });
});
