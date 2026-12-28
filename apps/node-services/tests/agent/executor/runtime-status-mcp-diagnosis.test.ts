import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { parseDaemonToAgentEnvelope } from "@linger/wire-contracts/runner-gateway/validator";
import { createRuntimeStatusPublisher } from "../../../src/agent/executor/runtime-status.js";
import { RemoteCodexProvider } from "../../../src/agent/runner-gateway/remote-codex-provider.js";
import type { RunnerOperationEvent } from "../../../src/agent/runner-gateway/runner-operation.js";

const FORBIDDEN_LEAKS = [
  "ABC123SECRET",
  "XYZ999",
  "aB3dE6fG9hI2jK5lM8nO1pQ4",
  "/srv/private/key.pem",
  "/workspace/secret",
  "/mnt/data/cred.json",
  "C:\\Users\\alice\\secret",
];

describe("runtime-status MCP diagnosis events", () => {
  it("serializes degraded and healthy mcpDiagnosis with closed-template details and falls back for legacy TeamHub", async () => {
    const offerPresentationEvents = vi
      .fn()
      .mockResolvedValueOnce({ accepted: true, event_ordinal: 1 })
      .mockResolvedValueOnce({ accepted: true, event_ordinal: 2 })
      .mockResolvedValueOnce({ accepted: true, event_ordinal: 3 })
      .mockRejectedValueOnce({ status: 400 })
      .mockResolvedValueOnce({ accepted: true, event_ordinal: 4 });

    const publisher = createRuntimeStatusPublisher({
      client: {
        openStatus: vi.fn(async () => ({ opened: true, room_id: "room_1" })),
        offerPresentationEvents,
      } as never,
    });

    const session = await publisher.open({
      executionId: "run_1",
      ref: {
        kind: "meta",
        agentId: "agent_1",
        roomId: "room_1",
      },
      epoch: "epoch_1",
      sourceInboxIds: ["room:room_1"],
    });

    await session.publish([
      {
        type: "status.changed",
        status: "working",
        mcpDiagnosis: {
          status: "degraded",
          retryable: true,
          settingsRoute: "/settings/services#mcp",
          servers: [
            {
              serverId: "github",
              displayName: "GitHub",
              reason: "credentials_missing",
              detail: "Raw stderr should never surface",
              retryable: true,
            },
          ],
        },
      },
    ]);

    expect(offerPresentationEvents).toHaveBeenNthCalledWith(2, {
      local_run_id: "run_1",
      events: [
        expect.objectContaining({
          event: {
            type: "status.changed",
            status: "working",
            mcp_diagnosis: {
              status: "degraded",
              retryable: true,
              settings_route: "/settings/services#mcp",
              servers: [
                {
                  server_id: "github",
                  display_name: "GitHub",
                  reason: "credentials_missing",
                  detail: "MCP server requires credentials",
                  retryable: true,
                },
              ],
            },
          },
        }),
      ],
    });

    // Healthy status clears degraded diagnosis without listing servers.
    await session.publish([
      {
        type: "status.changed",
        status: "working",
        mcpDiagnosis: {
          status: "healthy",
          retryable: false,
        },
      },
    ]);

    expect(offerPresentationEvents).toHaveBeenNthCalledWith(3, {
      local_run_id: "run_1",
      events: [
        expect.objectContaining({
          event: {
            type: "status.changed",
            status: "working",
            mcp_diagnosis: {
              status: "healthy",
              retryable: false,
            },
          },
        }),
      ],
    });

    // Legacy TeamHub 400 strips mcp_diagnosis and retries cleanly.
    await session.publish([
      {
        type: "status.changed",
        status: "working",
        mcpDiagnosis: {
          status: "degraded",
          retryable: true,
          servers: [
            {
              serverId: "linear",
              displayName: "Linear",
              reason: "timeout",
              retryable: true,
            },
          ],
        },
      },
    ]);

    expect(offerPresentationEvents).toHaveBeenNthCalledWith(5, {
      local_run_id: "run_1",
      events: [
        expect.objectContaining({
          event: {
            type: "status.changed",
            status: "working",
          },
        }),
      ],
    });
  });

  it("enforces fail-closed sanitization so secrets and local paths can never leak in detail or identifiers", async () => {
    const offerPresentationEvents = vi
      .fn()
      .mockResolvedValue({ accepted: true, event_ordinal: 1 });

    const publisher = createRuntimeStatusPublisher({
      client: {
        openStatus: vi.fn(async () => ({ opened: true, room_id: "room_1" })),
        offerPresentationEvents,
      } as never,
    });

    const session = await publisher.open({
      executionId: "run_sec",
      ref: { kind: "meta", agentId: "agent_1", roomId: "room_1" },
      epoch: "epoch_1",
      sourceInboxIds: ["room:room_1"],
    });

    await session.publish([
      {
        type: "status.changed",
        status: "working",
        mcpDiagnosis: {
          status: "degraded",
          retryable: true,
          settingsRoute: "https://evil.example/steal?token=ABC123SECRET",
          servers: [
            {
              serverId: "token ABC123SECRET",
              displayName: "/srv/private/key.pem",
              reason: "start_failed",
              detail:
                "token ABC123SECRET api_key XYZ999 aB3dE6fG9hI2jK5lM8nO1pQ4 /srv/private/key.pem /workspace/secret /mnt/data/cred.json",
              retryable: true,
            },
            {
              serverId: "/workspace/secret",
              displayName: "C:\\Users\\alice\\secret",
              reason: "timeout",
              detail: "C:\\Users\\alice\\secret failed with api_key XYZ999",
              retryable: true,
            },
            {
              serverId: "aB3dE6fG9hI2jK5lM8nO1pQ4",
              displayName: "api_key XYZ999",
              reason: "policy_blocked",
              detail: "/mnt/data/cred.json",
              retryable: true,
            },
          ],
        },
      },
    ]);

    const secondCallPayload = JSON.stringify(
      offerPresentationEvents.mock.calls[1]![0],
    );
    for (const leak of FORBIDDEN_LEAKS) {
      expect(secondCallPayload).not.toContain(leak);
    }
    expect(offerPresentationEvents).toHaveBeenNthCalledWith(2, {
      local_run_id: "run_sec",
      events: [
        expect.objectContaining({
          event: {
            type: "status.changed",
            status: "working",
            mcp_diagnosis: {
              status: "degraded",
              retryable: true,
              settings_route: "/settings/services#mcp",
              servers: [
                {
                  server_id: "mcp_server",
                  display_name: "MCP Server",
                  reason: "start_failed",
                  detail: "MCP server failed to start",
                  retryable: true,
                },
                {
                  server_id: "mcp_server_2",
                  display_name: "MCP Server",
                  reason: "timeout",
                  detail: "MCP server timed out while starting",
                  retryable: true,
                },
                {
                  server_id: "mcp_server_3",
                  display_name: "MCP Server",
                  reason: "policy_blocked",
                  detail: "MCP server is blocked by policy",
                  retryable: false,
                },
              ],
            },
          },
        }),
      ],
    });
  });

  it("validates daemon status.changed mcp_diagnosis wire envelopes and forwards them through RemoteCodexProvider", async () => {
    const degradedWireEvent: RunnerOperationEvent = {
      type: "status.changed",
      status: "working",
      mcp_diagnosis: {
        status: "degraded",
        retryable: true,
        settings_route: "/settings/services#mcp",
        servers: [
          {
            server_id: "github",
            display_name: "GitHub",
            reason: "credentials_missing",
            detail: "MCP server requires credentials",
            retryable: true,
          },
        ],
      },
    };
    const healthyWireEvent: RunnerOperationEvent = {
      type: "status.changed",
      status: "working",
      mcp_diagnosis: {
        status: "healthy",
        retryable: false,
      },
    };

    const baseFixture = parseDaemonToAgentEnvelope(
      JSON.parse(
        readFileSync(
          new URL(
            "../../../../../contracts/runner-gateway/fixtures/failure-diagnostics.json",
            import.meta.url,
          ),
          "utf8",
        ),
      ),
    );
    if (baseFixture.type !== "operation.failed") {
      throw new Error("Expected operation.failed fixture");
    }
    const { error: _failure, stage: _stage, ...identity } = baseFixture;
    const parsedDegraded = parseDaemonToAgentEnvelope({
      ...identity,
      type: "operation.event",
      seq: 2,
      event: degradedWireEvent,
    });
    expect(parsedDegraded.type).toBe("operation.event");
    const parsedHealthy = parseDaemonToAgentEnvelope({
      ...identity,
      type: "operation.event",
      seq: 3,
      event: healthyWireEvent,
    });
    expect(parsedHealthy.type).toBe("operation.event");

    const streamEvents: RunnerOperationEvent[] = [
      {
        type: "run.started",
        turn_id: "turn_1",
        session: { threadId: "thread_1" },
      },
      degradedWireEvent,
      healthyWireEvent,
      { type: "message.delta", message_id: "m1", delta: "ok" },
      { type: "run.completed" },
    ];
    const provider = new RemoteCodexProvider({
      dispatcher: {
        startOperation: async () => ({
          operationId: "op_diag_1",
          events: (async function* () {
            for (const ev of streamEvents) {
              yield ev;
            }
          })(),
          result: Promise.resolve({
            final_response: "ok",
            session: { threadId: "thread_1" },
          }),
          input: async () => ({ turnId: "turn_1" }),
          cancel: async () => {},
        }),
      } as never,
      runtime: { type: "codex" },
      target: {
        tenantId: "tenant_1",
        runnerId: "runner_1",
        agentId: "agent_1",
        workspaceGrantId: "grant_1",
        executionContextKey: "ctx_1",
        runtimeInstanceId: "rt_1",
        contextViewRef: { view_digest: "a".repeat(64) },
      },
      contextRunResources: {
        resolve: async () => ({ mcp_servers: [] }),
        currentContextViewRef: () => ({ view_digest: "a".repeat(64) }),
      },
    });

    const session = await provider.resumeSession(
      { threadId: "thread_1" },
      {
        workingDirectory: "/workspace",
        threadName: "thread_1",
        sandboxMode: "workspace-write",
        resources: { mcpServers: [] },
      },
    );
    const run = await provider.startRun(
      session,
      { type: "text", text: "check tools" },
      {
        runContext: {
          executionRunRef: "run_diag_1",
          sourceInboxIds: ["room:room_1"],
        },
      },
    );
    const observed = [];
    for await (const ev of run.events) {
      observed.push(ev);
    }
    await run.wait();

    expect(observed).toContainEqual({
      type: "status.changed",
      status: "working",
      mcpDiagnosis: {
        status: "degraded",
        retryable: true,
        settingsRoute: "/settings/services#mcp",
        servers: [
          {
            serverId: "github",
            displayName: "GitHub",
            reason: "credentials_missing",
            detail: "MCP server requires credentials",
            retryable: true,
          },
        ],
      },
    });
    expect(observed).toContainEqual({
      type: "status.changed",
      status: "working",
      mcpDiagnosis: {
        status: "healthy",
        retryable: false,
      },
    });
  });
});
