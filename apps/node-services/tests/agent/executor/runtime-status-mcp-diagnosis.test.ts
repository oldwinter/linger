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

  it("prevents server_id collisions with literal _N names in both orders", async () => {
    const cases: readonly {
      readonly name: string;
      readonly serverIds: readonly string[];
      readonly expectedIds: readonly string[];
    }[] = [
      {
        name: "fallbacks before literal mcp_server_2",
        serverIds: ["https://a.invalid", "https://b.invalid", "mcp_server_2"],
        expectedIds: ["mcp_server", "mcp_server_2", "mcp_server_2_2"],
      },
      {
        name: "literal mcp_server_2 before fallbacks",
        serverIds: ["mcp_server_2", "https://a.invalid", "https://b.invalid"],
        expectedIds: ["mcp_server_2", "mcp_server", "mcp_server_3"],
      },
    ];

    for (const testCase of cases) {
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
        executionId: "run_collision",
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
            servers: testCase.serverIds.map((serverId) => ({
              serverId,
              displayName: serverId,
              reason: "timeout" as const,
              retryable: true,
            })),
          },
        },
      ]);

      const offered = offerPresentationEvents.mock.calls[1]![0] as {
        events: {
          event: { mcp_diagnosis: { servers: { server_id: string }[] } };
        }[];
      };
      const gotIds = offered.events[0]!.event.mcp_diagnosis.servers.map(
        (server) => server.server_id,
      );
      expect(gotIds, testCase.name).toEqual(testCase.expectedIds);
      expect(new Set(gotIds).size, testCase.name).toBe(gotIds.length);
    }
  });

  it("truncates 64-char server_id before appending _N suffixes and guarantees round-trip safety", async () => {
    const long64 = "a".repeat(64);
    const prefix21 = "a".repeat(21);
    const prefix20 = "a".repeat(20);
    const dotPrefix62 = `s.${"a".repeat(60)}`;
    const dotChop2 = `s${"a".repeat(60)}1.x`;
    const dotChop12 = `s${"a".repeat(59)}1.xy`;
    const safePattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;

    const suffix21Inputs: string[] = [];
    for (let n = 10; n <= 20; n += 1) {
      suffix21Inputs.push(`s${"a".repeat(19)}_${n}`);
    }
    for (let n = 3; n <= 9; n += 1) {
      suffix21Inputs.push(`s${"a".repeat(60)}._${n}`);
    }
    suffix21Inputs.push(`s${"a".repeat(60)}._2`, `s${"a".repeat(60)}._2`);
    const suffix21Expected = [
      ...suffix21Inputs.slice(0, 19),
      `s${"a".repeat(19)}_21`,
    ];

    const cases: readonly {
      readonly name: string;
      readonly serverIds: readonly string[];
      readonly expectedIds: readonly string[];
    }[] = [
      {
        name: "11 identical 64-char all-letter names use 23-char short prefix across _9 -> _10",
        serverIds: Array.from({ length: 11 }, () => long64),
        expectedIds: [
          long64,
          `${prefix21}_2`,
          `${prefix21}_3`,
          `${prefix21}_4`,
          `${prefix21}_5`,
          `${prefix21}_6`,
          `${prefix21}_7`,
          `${prefix21}_8`,
          `${prefix21}_9`,
          `${prefix20}_10`,
          `${prefix20}_11`,
        ],
      },
      {
        name: "shared 62-char dot prefix followed by literal _2",
        serverIds: [`${dotPrefix62}bb`, `${dotPrefix62}bb`, `${dotPrefix62}_2`],
        expectedIds: [
          `${dotPrefix62}bb`,
          `${dotPrefix62}_2`,
          `${dotPrefix62}_3`,
        ],
      },
      {
        name: "literal _2 followed by shared 62-char dot prefix",
        serverIds: [`${dotPrefix62}_2`, `${dotPrefix62}bb`, `${dotPrefix62}bb`],
        expectedIds: [
          `${dotPrefix62}_2`,
          `${dotPrefix62}bb`,
          `${dotPrefix62}_3`,
        ],
      },
      {
        name: "64-char dot-chopping 2x falls back to 23-char short prefix",
        serverIds: [dotChop2, dotChop2],
        expectedIds: [dotChop2, `s${"a".repeat(20)}_2`],
      },
      {
        name: "64-char dot-chopping 12x keeps dot for _2.._9 and falls back to 23-char for _10.._12",
        serverIds: Array.from({ length: 12 }, () => dotChop12),
        expectedIds: [
          dotChop12,
          `s${"a".repeat(59)}1._2`,
          `s${"a".repeat(59)}1._3`,
          `s${"a".repeat(59)}1._4`,
          `s${"a".repeat(59)}1._5`,
          `s${"a".repeat(59)}1._6`,
          `s${"a".repeat(59)}1._7`,
          `s${"a".repeat(59)}1._8`,
          `s${"a".repeat(59)}1._9`,
          `s${"a".repeat(19)}_10`,
          `s${"a".repeat(19)}_11`,
          `s${"a".repeat(19)}_12`,
        ],
      },
      {
        name: "20-server collision forcing _21 suffix",
        serverIds: suffix21Inputs,
        expectedIds: suffix21Expected,
      },
      {
        name: "secret prefix sk-12345 falls back to mcp_server_2",
        serverIds: ["sk-12345", "sk-12345"],
        expectedIds: ["sk-12345", "mcp_server_2"],
      },
      {
        name: "short truncation keyword falls back to mcp_server_2",
        serverIds: [
          `${"a".repeat(14)}_secretive`,
          `${"a".repeat(14)}_secretive`,
        ],
        expectedIds: [`${"a".repeat(14)}_secretive`, "mcp_server_2"],
      },
    ];

    for (const testCase of cases) {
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
        executionId: "run_len64",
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
            servers: testCase.serverIds.map((serverId) => ({
              serverId,
              displayName: serverId,
              reason: "timeout" as const,
              retryable: true,
            })),
          },
        },
      ]);

      const offered = offerPresentationEvents.mock.calls[1]![0] as {
        events: {
          event: { mcp_diagnosis: { servers: { server_id: string }[] } };
        }[];
      };
      const gotIds = offered.events[0]!.event.mcp_diagnosis.servers.map(
        (server) => server.server_id,
      );
      expect(gotIds, testCase.name).toEqual(testCase.expectedIds);
      for (const id of gotIds) {
        expect(id.length, `${testCase.name}: ${id}`).toBeLessThanOrEqual(64);
        expect(id, testCase.name).toMatch(safePattern);
      }

      // Re-publishing the serialized IDs must be strictly idempotent (no opaque-secret fallback).
      await session.publish([
        {
          type: "status.changed",
          status: "working",
          mcpDiagnosis: {
            status: "degraded",
            retryable: true,
            servers: gotIds.map((serverId) => ({
              serverId,
              displayName: serverId,
              reason: "timeout" as const,
              retryable: true,
            })),
          },
        },
      ]);
      const reOffered = offerPresentationEvents.mock.calls[2]![0] as {
        events: {
          event: { mcp_diagnosis: { servers: { server_id: string }[] } };
        }[];
      };
      expect(
        reOffered.events[0]!.event.mcp_diagnosis.servers.map(
          (s) => s.server_id,
        ),
        `${testCase.name} idempotent round-trip`,
      ).toEqual(gotIds);
    }
  });

  it("maintains retryable parity at the 20-server boundary and rejects >20 servers", async () => {
    const offerPresentationEvents = vi
      .fn()
      .mockResolvedValue({ accepted: true, event_ordinal: 1 });
    const logger = { log: vi.fn() };
    const publisher = createRuntimeStatusPublisher({
      client: {
        openStatus: vi.fn(async () => ({ opened: true, room_id: "room_1" })),
        offerPresentationEvents,
      } as never,
      logger: logger as never,
    });
    const session = await publisher.open({
      executionId: "run_bound",
      ref: { kind: "meta", agentId: "agent_1", roomId: "room_1" },
      epoch: "epoch_1",
      sourceInboxIds: ["room:room_1"],
    });

    const nonRetryable20 = Array.from({ length: 20 }, (_, idx) => ({
      serverId: `s${String(idx + 1).padStart(2, "0")}`,
      displayName: `S${String(idx + 1).padStart(2, "0")}`,
      reason: "policy_blocked" as const,
      retryable: true,
    }));

    await session.publish([
      {
        type: "status.changed",
        status: "working",
        mcpDiagnosis: {
          status: "degraded",
          retryable: true,
          servers: nonRetryable20,
        },
      },
    ]);
    const nonRetryablePayload = offerPresentationEvents.mock.calls[1]![0] as {
      events: {
        event: {
          mcp_diagnosis: {
            retryable: boolean;
            servers: { retryable: boolean }[];
          };
        };
      }[];
    };
    expect(nonRetryablePayload.events[0]!.event.mcp_diagnosis.retryable).toBe(
      false,
    );
    expect(
      nonRetryablePayload.events[0]!.event.mcp_diagnosis.servers.every(
        (s) => !s.retryable,
      ),
    ).toBe(true);

    const retryableAt20 = nonRetryable20.map((srv, idx) =>
      idx === 19
        ? { ...srv, reason: "timeout" as const, retryable: true }
        : srv,
    );
    await session.publish([
      {
        type: "status.changed",
        status: "working",
        mcpDiagnosis: {
          status: "degraded",
          retryable: true,
          servers: retryableAt20,
        },
      },
    ]);
    const retryablePayload = offerPresentationEvents.mock.calls[2]![0] as {
      events: { event: { mcp_diagnosis: { retryable: boolean } } }[];
    };
    expect(retryablePayload.events[0]!.event.mcp_diagnosis.retryable).toBe(
      true,
    );

    // >20 servers must be rejected cleanly without sending an oversized payload.
    await session.publish([
      {
        type: "status.changed",
        status: "working",
        mcpDiagnosis: {
          status: "degraded",
          retryable: true,
          servers: [
            ...nonRetryable20,
            {
              serverId: "s21",
              displayName: "S21",
              reason: "timeout" as const,
              retryable: true,
            },
          ],
        },
      },
    ]);
    expect(offerPresentationEvents).toHaveBeenCalledTimes(3);
    expect(logger.log).toHaveBeenCalledWith(
      "warn",
      "runtime_status.update_invalid",
      expect.objectContaining({ executionId: "run_bound" }),
    );
  });

  it("blocks raw opaque secrets ending with _<digits> in both server_id and display_name", async () => {
    const opaqueSecrets = [
      "abcdefghijklmnopqrstuv_2",
      "abcdefghijklmnopqrst_1234",
      "abcdefghijklmnopqrstuvwxyz_99",
      "aB3dE6fG9hI2jK5lM8nO1pQ4_2",
      "tokenvaluewithdigitsonly_99",
    ];
    for (const secret of opaqueSecrets) {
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
        executionId: "run_secret_suffix",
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
            servers: [
              {
                serverId: secret,
                displayName: secret,
                reason: "start_failed",
                retryable: true,
              },
            ],
          },
        },
      ]);

      const payload = JSON.stringify(offerPresentationEvents.mock.calls[1]![0]);
      expect(payload, secret).not.toContain(secret);
      expect(offerPresentationEvents).toHaveBeenNthCalledWith(2, {
        local_run_id: "run_secret_suffix",
        events: [
          expect.objectContaining({
            event: expect.objectContaining({
              mcp_diagnosis: expect.objectContaining({
                servers: [
                  expect.objectContaining({
                    server_id: "mcp_server",
                    display_name: "MCP Server",
                  }),
                ],
              }),
            }),
          }),
        ],
      });
    }
  });
});
