import { describe, expect, it, vi } from "vitest";
import { createLocalContextRuntimeBackend } from "../../../src/agent/executor/local-backend.js";
import { encodeExecutionContextRef } from "../../../src/agent/executor/context-ref.js";
import { LocalComputerModelError } from "../../../src/agent/runner-gateway/local-computer-management.js";
import { createTestRunnerGateway } from "../test-support/runner-gateway.js";
import {
  acceptReadyConnection,
  acknowledgeEnsuredAgent,
  contextHello,
  defaultAgentPlacement,
  localContextViewIdentity,
  RecordingPeer,
  sequenceIds,
} from "./runner-gateway-fixtures.js";

describe("RunnerGateway Antigravity catalog recovery", () => {
  it("recovers cold-start preflight and next-turn resolveInstructionTier end-to-end with real RunnerGateway", async () => {
    const gateway = createTestRunnerGateway({
      heartbeatIntervalMs: 1_000,
      antigravityModelRecoveryWaitMs: 3_000,
      createId: sequenceIds(),
    });
    const peer = new RecordingPeer();
    const connection = await acceptReadyConnection(
      gateway,
      peer,
      {
        ...contextHello(),
        runtimes: ["antigravity"],
        runtime_diagnostics: [
          {
            type: "antigravity",
            status: "ready",
            protocol: "acp",
            checked_at: "2026-12-16T00:00:00Z",
            account_email: "exhausted-a@example.com",
            models: [
              {
                id: "gemini-4-hydrogen",
                label: "Gemini 4 Hydrogen",
                allowed_reasoning_effort: [],
              },
              {
                id: "gemini-4-neon",
                label: "Gemini 4 Neon",
                allowed_reasoning_effort: [],
                context_window: 1_000_000,
              },
            ],
          },
        ],
      },
      defaultAgentPlacement({
        workspaceGrantId: "grant-owner",
        runtime: { type: "antigravity", model: "gemini-4-neon" },
      }),
    );

    let diagRevision = 2;
    // Account A degrades to models=1 before the cold-start message arrives.
    await connection.receive({
      type: "runner.runtime_diagnostics",
      protocol_version: "2",
      runner_id: "runner-local",
      revision: diagRevision,
      sent_at: "2026-12-16T00:00:01Z",
      runtime_diagnostics: [
        {
          type: "antigravity",
          status: "ready",
          protocol: "acp",
          checked_at: "2026-12-16T00:00:01Z",
          account_email: "exhausted-a@example.com",
          models: [
            {
              id: "gemini-4-hydrogen",
              label: "Gemini 4 Hydrogen",
              allowed_reasoning_effort: [],
            },
          ],
        },
      ],
    });
    let vaultCalls = 0;
    const origSend = peer.send.bind(peer);
    peer.send = async (envelope) => {
      await origSend(envelope);
      if (
        envelope.type === "execute" &&
        envelope.kind === "antigravity_vault"
      ) {
        vaultCalls += 1;
        const nextRevision = ++diagRevision;
        queueMicrotask(() => {
          void connection.receive({
            type: "runner.runtime_diagnostics",
            protocol_version: "2",
            runner_id: envelope.runner_id,
            revision: nextRevision,
            sent_at: "2026-12-16T00:00:02Z",
            runtime_diagnostics: [
              {
                type: "antigravity",
                status: "ready",
                protocol: "acp",
                checked_at: "2026-12-16T00:00:02Z",
                account_email: `healthy-${vaultCalls}@example.com`,
                models: [
                  {
                    id: "gemini-4-hydrogen",
                    label: "Gemini 4 Hydrogen",
                    allowed_reasoning_effort: [],
                  },
                  {
                    id: "gemini-4-neon",
                    label: "Gemini 4 Neon",
                    allowed_reasoning_effort: [],
                    context_window: 1_000_000,
                  },
                ],
              },
            ],
          });
        });
      }
      if (envelope.type === "agent_runner.ensure") {
        queueMicrotask(() => {
          void acknowledgeEnsuredAgent(connection, peer);
        });
      }
    };

    const viewDigest = "a".repeat(64);
    const backend = createLocalContextRuntimeBackend({
      gateway,
      contextViewContent: {
        snapshot: async () => ({
          viewDigest,
          release: () => undefined,
        }),
        publishMedia: () => ({
          sha256: "0".repeat(64),
          release: () => undefined,
        }),
        contentUrl: () => "https://agent.example/v1/context-content/token",
        handle: async () => new Response(null, { status: 404 }),
      },
      mcpRelay: { register: vi.fn(() => []), rebind: vi.fn(), revoke: vi.fn() },
    });

    const context = localContextViewIdentity();
    const ref = {
      kind: "meta" as const,
      agentId: context.agentId,
      roomId: "room-1",
    };
    const contextKey = encodeExecutionContextRef(ref);
    const runtime = {
      type: "local" as const,
      model: "gemini-4-neon",
      placement: {
        type: "local" as const,
        tenantId: context.tenantId,
        ownerActorId: "actor-alice",
        computerId: context.computerId,
        runtimeType: "antigravity" as const,
        workspaceGrantId: context.workspaceGrantId,
        assignmentRevision: 1,
      },
    };
    const coldSignal = new AbortController().signal;

    // 1. Cold-start preflight recovers from degraded models=1 catalog once.
    const preflight = await backend.preflight?.({
      ref,
      runtime,
      signal: coldSignal,
    });
    expect(preflight).toEqual({ instructionTier: "compact" });
    expect(vaultCalls).toBe(1);

    const activation = await backend.activate({
      ref,
      tenantId: context.tenantId,
      actorId: "actor-alice",
      runtimeInstanceKey: contextKey,
      viewPlan: { ref, contextKey, mappings: [] },
      agent: { name: "Antigravity Agent", instructions: "Be useful." },
      runtime,
      resources: { skills: [] },
      signal: coldSignal,
      logger: {
        child() {
          return this;
        },
        log() {},
      },
    });
    try {
      // 2. First-turn prepareNextRun (resolveInstructionTier) right after
      // cold-start recovery MUST share the already-consumed cold-start budget
      // rather than waiting a second time if the catalog re-degrades.
      await connection.receive({
        type: "runner.runtime_diagnostics",
        protocol_version: "2",
        runner_id: context.computerId,
        revision: ++diagRevision,
        sent_at: "2026-12-16T00:00:05Z",
        runtime_diagnostics: [
          {
            type: "antigravity",
            status: "ready",
            protocol: "acp",
            checked_at: "2026-12-16T00:00:05Z",
            account_email: "exhausted-b@example.com",
            models: [
              {
                id: "gemini-4-hydrogen",
                label: "Gemini 4 Hydrogen",
                allowed_reasoning_effort: [],
              },
            ],
          },
        ],
      });
      await expect(
        activation.resolveInstructionTier?.(new AbortController().signal),
      ).rejects.toBeInstanceOf(LocalComputerModelError);
      expect(vaultCalls).toBe(1);

      // 3. Once the first Run settles (or preparation failure ends it), the
      // next turn's resolveInstructionTier gets a fresh per-Run budget,
      // recovers once, and waits until placement is ready.
      activation.setActiveRunContext(null);
      const nextTier = await activation.resolveInstructionTier?.(
        new AbortController().signal,
      );
      expect(nextTier).toBe("compact");
      expect(vaultCalls).toBe(2);
      expect(activation.isPlacementCurrent?.()).toBe(true);
    } finally {
      await activation.deactivate();
      gateway.close();
    }
  });

  it.each(["orca", "native_single"] as const)(
    "waits for B when %s reports a stale current A during an Orca switch",
    async (source) => {
      const gateway = createTestRunnerGateway({
        heartbeatIntervalMs: 1_000,
        antigravityModelRecoveryWaitMs: 2_000,
        createId: sequenceIds(),
      });
      const peer = new RecordingPeer();
      let diagRevision = 1;
      const connection = await acceptReadyConnection(
        gateway,
        peer,
        {
          ...contextHello(),
          runtimes: ["antigravity"],
          runtime_diagnostics: [
            {
              type: "antigravity",
              status: "ready",
              protocol: "acp",
              checked_at: "2026-12-16T00:00:00Z",
              account_email: "before-a@example.com",
              models: [
                {
                  id: "gemini-4-hydrogen",
                  label: "Gemini 4 Hydrogen",
                  allowed_reasoning_effort: [],
                },
                {
                  id: "gemini-4-neon",
                  label: "Gemini 4 Neon",
                  allowed_reasoning_effort: [],
                },
              ],
            },
          ],
        },
        defaultAgentPlacement({
          workspaceGrantId: "grant-owner",
          runtime: { type: "antigravity", model: "gemini-4-neon" },
        }),
      );
      await connection.receive({
        type: "runner.runtime_diagnostics",
        protocol_version: "2",
        runner_id: "runner-local",
        revision: ++diagRevision,
        sent_at: "2026-12-16T00:00:01Z",
        runtime_diagnostics: [
          {
            type: "antigravity",
            status: "ready",
            protocol: "acp",
            checked_at: "2026-12-16T00:00:01Z",
            account_email: "before-a@example.com",
            models: [
              {
                id: "gemini-4-hydrogen",
                label: "Gemini 4 Hydrogen",
                allowed_reasoning_effort: [],
              },
            ],
          },
        ],
      });

      const origSend = peer.send.bind(peer);
      peer.send = async (frame) => {
        await origSend(frame);
        if (frame.type === "execute" && frame.kind === "antigravity_vault") {
          // Simulate an inconsistent mid-switch snapshot where accounts marks
          // Account B active while current_account still echoes Account A.
          queueMicrotask(() => {
            void connection.receive({
              type: "executed",
              kind: "antigravity_vault",
              action: "list",
              outcome: "succeeded",
              protocol_version: "2",
              command_id: frame.command_id,
              runner_id: frame.runner_id,
              tenant_id: frame.tenant_id,
              owner_actor_id: frame.owner_actor_id,
              connection_epoch: frame.connection_epoch,
              expires_at: frame.expires_at,
              snapshot: {
                source,
                orca_installed: true,
                storage_mode: "orca",
                current_account: {
                  present: true,
                  account_id: "acct-b",
                  email: "before-a@example.com",
                  display_name: "after-b@example.com",
                  storage_mode: "orca",
                },
                accounts:
                  source === "native_single"
                    ? []
                    : [
                        {
                          id: "acct-a",
                          email: "before-a@example.com",
                          display_name: "before-a@example.com",
                          is_active: false,
                          is_selected: false,
                        },
                        {
                          id: "acct-b",
                          email: "after-b@example.com",
                          display_name: "after-b@example.com",
                          is_active: true,
                          is_selected: true,
                        },
                      ],
              },
            });
          });
          // Refreshed diagnostics arrive shortly after the inconsistent vault
          // snapshot; recovery must wait for them instead of aborting early.
          setTimeout(() => {
            void connection.receive({
              type: "runner.runtime_diagnostics",
              protocol_version: "2",
              runner_id: frame.runner_id,
              revision: ++diagRevision,
              sent_at: "2026-12-16T00:00:02Z",
              runtime_diagnostics: [
                {
                  type: "antigravity",
                  status: "ready",
                  protocol: "acp",
                  checked_at: "2026-12-16T00:00:02Z",
                  account_email: "after-b@example.com",
                  models: [
                    {
                      id: "gemini-4-neon",
                      label: "Gemini 4 Neon",
                      allowed_reasoning_effort: [],
                    },
                  ],
                },
              ],
            });
          }, 30);
        }
      };

      const context = localContextViewIdentity();
      try {
        const recovered = await gateway.recoverAntigravityModelCatalog({
          tenantId: context.tenantId,
          ownerActorId: "actor-alice",
          computerId: context.computerId,
          modelId: "gemini-4-neon",
        });
        expect(recovered).toBe(true);
      } finally {
        gateway.close();
      }
    },
  );
});
