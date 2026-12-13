import { afterEach, describe, expect, it, vi } from "vitest";

import { LocalMcpRelay } from "../../../src/agent/runner-gateway/local-mcp-relay.js";
import type { AgentLogger } from "../../../src/agent/observability/agent-log.js";
import { deferred } from "./runner-gateway-fixtures.js";

afterEach(() => {
  vi.restoreAllMocks();
});

const silentAuditLog: AgentLogger = {
  log: () => undefined,
  child: () => silentAuditLog,
};

const makeBatchRequest = (
  relayUrl: string,
  token: string,
  operationId: string,
  batchSize: number,
): Request =>
  new Request(relayUrl, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      "x-linger-operation-id": operationId,
      "x-linger-execution-lease-id": "lease-1",
    },
    body: JSON.stringify(
      Array.from({ length: batchSize }, (_, index) => ({
        jsonrpc: "2.0",
        id: index + 1,
        method: "tools/call",
        params: { name: "tool_a", arguments: {} },
      })),
    ),
  });

describe("LocalMcpRelay authority concurrency cap (#817)", () => {
  it("rejects the second concurrent batched request from a distinct operation when authority cap would be exceeded", async () => {
    const authGates = [deferred<void>(), deferred<void>()];
    const authReached = [deferred<void>(), deferred<void>()];
    let authCalls = 0;

    let activeUpstreamUnits = 0;
    let maxUpstreamUnitsObserved = 0;
    const upstreamStarted = deferred<void>();
    const finishUpstream = deferred<Response>();

    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation((_input, init) => {
        const body = init?.body;
        const decoded =
          body instanceof ArrayBuffer
            ? new TextDecoder().decode(new Uint8Array(body))
            : "";
        const parsed = JSON.parse(decoded) as unknown;
        const units = Array.isArray(parsed) ? Math.max(1, parsed.length) : 1;
        activeUpstreamUnits += units;
        maxUpstreamUnitsObserved = Math.max(
          maxUpstreamUnitsObserved,
          activeUpstreamUnits,
        );
        upstreamStarted.resolve();
        return finishUpstream.promise.then((response) => {
          activeUpstreamUnits -= units;
          return response;
        });
      });

    const relay = new LocalMcpRelay({
      publicOrigin: "https://agent.test",
      maxActiveRequestsPerOperation: 4,
      maxActiveRequests: 12,
      auditLog: silentAuditLog,
      authorizer: {
        authorizeLocalMcpRelay: () => {
          const idx = authCalls++;
          if (idx < authReached.length) {
            authReached[idx]!.resolve();
            return authGates[idx]!.promise;
          }
          return undefined;
        },
      },
    });

    const [descriptor] = relay.register({
      run: {
        computerId: "comp-1",
        tenantId: "t1",
        agentId: "a1",
        runnerRevision: 1,
        workspaceGrantId: "wg-1",
        executionRunRef: "run-1",
        executionContextKey: "ctx-1",
        runtimeInstanceId: "inst-1",
        viewDigest: "digest-1",
      },
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      servers: [
        {
          mcpId: "mcp-1",
          name: "srv",
          url: "https://tools.test/mcp",
          toolNames: ["tool_a"],
        },
      ],
    });
    if (!descriptor) throw new Error("No descriptor");
    const relayId = new URL(descriptor.relay_url).pathname.split("/").at(-1)!;

    try {
      // Exact #817 5-step counterexample: two distinct operations each send a
      // batch of 3 tool calls against the same authority with cap = 4.
      const req1 = relay.handle(
        relayId,
        makeBatchRequest(
          descriptor.relay_url,
          descriptor.relay_token,
          "op-1",
          3,
        ),
      );
      const req2 = relay.handle(
        relayId,
        makeBatchRequest(
          descriptor.relay_url,
          descriptor.relay_token,
          "op-2",
          3,
        ),
      );

      await Promise.all([authReached[0]!.promise, authReached[1]!.promise]);

      authGates[0]!.resolve();
      await upstreamStarted.promise;

      authGates[1]!.resolve();
      const secondResponse = await req2;
      expect(secondResponse.status).toBe(429);
      expect(maxUpstreamUnitsObserved).toBeLessThanOrEqual(4);
      expect(fetchSpy).toHaveBeenCalledTimes(1);

      finishUpstream.resolve(new Response(null, { status: 204 }));
      expect((await req1).status).toBe(204);

      // Capacity is fully released after both requests settle.
      const followUp = await relay.handle(
        relayId,
        makeBatchRequest(
          descriptor.relay_url,
          descriptor.relay_token,
          "op-3",
          4,
        ),
      );
      expect(followUp.status).toBe(204);
    } finally {
      authGates[0]!.resolve();
      authGates[1]!.resolve();
      finishUpstream.resolve(new Response(null, { status: 204 }));
      await relay.close();
    }
  });
});
