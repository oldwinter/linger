import { describe, expect, it, vi } from "vitest";
import { createTeamHubGhostStore } from "../../../src/agent/executor/ghost-store.js";
import { TeamHubRuntimeStateError } from "../../../src/agent/executor/teamhub-runtime-state-client.js";
import type {
  RuntimeConfigSnapshot,
  TeamHubRuntimeStateClient,
} from "../../../src/agent/executor/teamhub-runtime-state-client.js";
import { assembleExecutionContextDeveloperInstructions } from "../../../src/agent/agent-features/context-instructions/context-instructions.js";
import { createAgentManagerHttpServer } from "../../../src/agent/executor/http/agent-manager-http-server.js";
import type {
  AgentDeletionOptions,
  AgentManagerApi,
} from "../../../src/agent/executor/agent-manager-api.js";
import type { Ghost } from "../../../src/agent/executor/ghost.js";
import type { LocalRuntimeSettings } from "../../../src/agent/runtime-settings.js";
import type { LocalAgentRunnerManagement } from "../../../src/agent/runner-gateway/local-computer-management.js";

const sampleSnapshot = (agentId: string): RuntimeConfigSnapshot => ({
  agent_id: agentId,
  actor_id: "actor_helper_1",
  tenant_id: "tenant_1",
  agent: {
    name: "Release Helper",
    instructions: "Help coordinate releases cleanly.",
  },
  configuration_revision: "3",
  runtime_configuration_revision: "2",
  permission_review: false,
  content_hash: "a".repeat(64),
  runtime: {
    type: "local",
    model: "gpt-5",
    placement: {
      tenant_id: "tenant_1",
      owner_actor_id: "actor_alice",
      computer_id: "comp_1",
      runtime_type: "codex",
      workspace_grant_id: "wg_1",
      assignment_revision: "1",
    },
  },
  resources: {
    skills: [],
    mcp_servers: [],
  },
});

const parseRuntime = (): LocalRuntimeSettings => ({
  type: "local",
  model: "gpt-5",
  placement: {
    type: "local",
    tenantId: "tenant_1",
    ownerActorId: "actor_alice",
    computerId: "comp_1",
    runtimeType: "codex",
    workspaceGrantId: "wg_1",
    assignmentRevision: 1,
  },
});

describe("Helper archive lifecycle and prompt context", () => {
  it("evicts cached Ghost on archive 404 and restores it cleanly when TeamHub returns 200 again", async () => {
    let archived = false;
    const getConfig = vi.fn(async (agentId: string) => {
      if (archived) {
        throw new TeamHubRuntimeStateError(404, "not_found", "archived", false);
      }
      return sampleSnapshot(agentId);
    });
    const getDeletionSnapshot = vi.fn(async () => {
      throw new TeamHubRuntimeStateError(
        404,
        "not_found",
        "not revoked",
        false,
      );
    });
    const client = {
      getConfig,
      getDeletionSnapshot,
    } as unknown as TeamHubRuntimeStateClient;

    const store = createTeamHubGhostStore({
      client,
      listAgentIds: async () => ["agent_helper_1"],
      parseRuntime,
    });

    const initial = await store.get("agent_helper_1");
    expect(initial?.agent.name).toBe("Release Helper");

    archived = true;
    await expect(store.refresh?.("agent_helper_1")).rejects.toThrow();
    expect(await store.get("agent_helper_1")).toBeNull();
    expect(await store.getDeletionIdentity?.("agent_helper_1")).toBeNull();

    archived = false;
    await store.refresh?.("agent_helper_1");
    const restored = await store.get("agent_helper_1");
    expect(restored?.agent.name).toBe("Release Helper");
  });

  it("routes inactive registration notifications to deactivateInactiveAgent without calling deleteAgent", async () => {
    const deactivated: string[] = [];
    const deleted: string[] = [];
    const finalizedRunners: string[] = [];

    const api: AgentManagerApi<LocalRuntimeSettings> = {
      cancelLocalRun: async () => "not_found",
      getGhost: async () => null,
      refreshAgent: async () => null,
      deleteAgent: async (agentId: string) => {
        deleted.push(agentId);
        return "deleted";
      },
      deactivateInactiveAgent: async (
        agentId: string,
        options?: AgentDeletionOptions,
      ) => {
        deactivated.push(agentId);
        await options?.beforeIdentityRemoval?.();
        return "suspended";
      },
    };

    const runnerManagement = {
      noteAgentPlacement: vi.fn(async () => undefined),
      finalizeDeletedLocalAgentRunner: vi.fn(async (agentId: string) => {
        finalizedRunners.push(agentId);
      }),
    } as unknown as LocalAgentRunnerManagement;

    const handle = createAgentManagerHttpServer({
      api,
      host: "127.0.0.1",
      port: 0,
      serviceToken: "secret-token",
      localComputerManagement: runnerManagement,
    });
    const address = await handle.start();
    try {
      const response = await fetch(
        `http://${address.host}:${address.port}/v1/agents/agent_archived_1/registration-changes`,
        {
          method: "POST",
          headers: { authorization: "Bearer secret-token" },
        },
      );
      expect(response.status).toBe(204);
      expect(deactivated).toEqual(["agent_archived_1"]);
      expect(deleted).toEqual([]);
      expect(finalizedRunners).toContain("agent_archived_1");
    } finally {
      await handle.close();
    }
  });

  it("keeps legacy Agent instructions unchanged and renders structured <helper-context> when configured", () => {
    const legacy = assembleExecutionContextDeveloperInstructions({
      contextKind: "meta",
      roomId: "room_1",
      roomKind: "direct",
      agentName: "Legacy Helper",
      agentActorId: "actor_legacy",
      agentType: "general",
      sponsor: { actorId: "actor_alice", displayName: "Alice" },
      connectedApps: false,
      connectedAppKeys: [],
      connectableAppKeys: [],
      instructionTier: "compact",
    });
    expect(legacy.dynamic ?? "").not.toContain("<helper-context>");

    const configured = assembleExecutionContextDeveloperInstructions({
      contextKind: "meta",
      roomId: "room_1",
      roomKind: "direct",
      agentName: "Handbook QA",
      agentActorId: "actor_qa",
      agentType: "general",
      sponsor: { actorId: "actor_alice", displayName: "Alice" },
      helperPurpose: "on_demand_qa",
      helperRule: "Answer using attached references only.",
      knowledgeSources: [
        {
          id: "aks_1",
          sourceKind: "note",
          title: "Release policy",
          provenanceLabel: "From Launch Helper",
          excerpt: "Tag releases only after smoke tests pass.",
        },
      ],
      connectedApps: false,
      connectedAppKeys: [],
      connectableAppKeys: [],
      instructionTier: "compact",
    });
    expect(configured.static).toBe(legacy.static);
    expect(configured.dynamic).toContain("<helper-context>");
    expect(configured.dynamic).toContain('"purpose":"on_demand_qa"');
    expect(configured.dynamic).toContain(
      '"guideline":"Answer using attached references only."',
    );
    expect(configured.dynamic).toContain('"title":"Release policy"');
  });

  it("exposes Ghost type compatibility on refresh when Helper returns active", async () => {
    const noted: Array<{ agentId: string; computerId: string }> = [];
    const activeGhost: Ghost<LocalRuntimeSettings> = {
      agentId: "agent_restored_1",
      actorId: "actor_restored_1",
      tenantId: "tenant_1",
      revision: "4",
      agent: { name: "Restored Helper", instructions: "Help." },
      runtime: parseRuntime(),
      resources: { skills: [], mcpServers: [] },
    };
    const api: AgentManagerApi<LocalRuntimeSettings> = {
      cancelLocalRun: async () => "not_found",
      getGhost: async () => activeGhost,
      refreshAgent: async () => activeGhost,
      deleteAgent: async () => "not_found",
      deactivateInactiveAgent: async () => "not_found",
    };
    const runnerManagement = {
      noteAgentPlacement: vi.fn(async (agentId: string, computerId: string) => {
        noted.push({ agentId, computerId });
      }),
      finalizeDeletedLocalAgentRunner: vi.fn(async () => undefined),
    } as unknown as LocalAgentRunnerManagement;

    const handle = createAgentManagerHttpServer({
      api,
      host: "127.0.0.1",
      port: 0,
      serviceToken: "secret-token",
      localComputerManagement: runnerManagement,
    });
    const address = await handle.start();
    try {
      const response = await fetch(
        `http://${address.host}:${address.port}/v1/agents/agent_restored_1/registration-changes`,
        {
          method: "POST",
          headers: { authorization: "Bearer secret-token" },
        },
      );
      expect(response.status).toBe(204);
      expect(noted).toEqual([
        { agentId: "agent_restored_1", computerId: "comp_1" },
      ]);
    } finally {
      await handle.close();
    }
  });
});
