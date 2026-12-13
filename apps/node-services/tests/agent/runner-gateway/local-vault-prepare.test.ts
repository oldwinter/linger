import { describe, expect, it } from "vitest";
import { LocalMcpRelay } from "../../../src/agent/runner-gateway/local-mcp-relay.js";
import { createTestRunnerGateway } from "../test-support/runner-gateway.js";
import {
  acceptReadyConnection,
  contextHello,
  contextRunTarget,
  defaultAgentPlacement,
  event,
  localContextViewIdentity,
  RecordingPeer,
  sequenceIds,
} from "./runner-gateway-fixtures.js";

describe("RunnerOperation local vault preparation guard (P1-1)", () => {
  it("skips vaultless speculative prepare when local_vault_ids is non-empty on a resumed Codex run", async () => {
    const gateway = createTestRunnerGateway({
      heartbeatIntervalMs: 1_000,
      createId: sequenceIds(),
    });
    const peer = new RecordingPeer();
    const connection = await acceptReadyConnection(
      gateway,
      peer,
      contextHello(),
      defaultAgentPlacement({ workspaceGrantId: "grant-owner" }),
    );
    const context = localContextViewIdentity();
    const relay = new LocalMcpRelay({
      publicOrigin: "https://agent.test",
      authorizer: {
        authorizeLocalMcpRelay: (options) =>
          gateway.authorizeLocalMcpRelay(options),
      },
    });
    const [descriptor] = relay.register({
      run: { ...context, executionRunRef: "local-run-context-1" },
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      servers: [
        { name: "teamhub", url: "https://teamhub.test/mcp", toolNames: [] },
      ],
    });
    if (!descriptor) throw new Error("Expected relay descriptor");

    const baseTarget = contextRunTarget(context, [descriptor]);
    const targetWithVaults = {
      ...baseTarget,
      request: {
        ...baseTarget.request,
        run_resources: {
          ...baseTarget.request.run_resources,
          local_vault_ids: ["lvlt_abcdefgh1234"],
        },
      },
    };

    const operation = await gateway.startOperation(targetWithVaults);
    const prepareFrames = peer.sent.filter(
      (frame) => frame.type === "prepare" && frame.target === "operation",
    );
    expect(prepareFrames).toHaveLength(0);

    const start = peer.sent.at(-1);
    if (start?.type !== "operation.start") {
      throw new Error("Expected operation.start");
    }
    expect(start.request.run_resources.local_vault_ids).toEqual([
      "lvlt_abcdefgh1234",
    ]);

    await connection.receive(
      event(start, 1, {
        type: "operation.accepted",
        command_id: start.command_id,
        runner_pid: 100,
      }),
    );
    await connection.receive(
      event(start, 2, {
        type: "operation.completed",
        result: {
          type: "run",
          final_response: "ok",
          session: { thread_id: "thread-1" },
        },
      }),
    );
    await operation.result;
  });
});
