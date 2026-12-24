import type {
  RuntimeDiagnostic,
  RuntimeHealth,
} from "@linger/wire-contracts/runner-gateway/types";
import { expect, it, vi } from "vitest";
import {
  createTestRunnerGateway,
  testRegistryOf,
} from "../test-support/runner-gateway.js";
import {
  acceptReadyConnection,
  contextHello,
  contextRunTarget,
  defaultAgentPlacement,
  localContextViewIdentity,
  RecordingPeer,
} from "./runner-gateway-fixtures.js";
import { runtimeDiagnostics } from "./runtime-diagnostics-fixture.js";

const healthy = {
  state: "healthy",
  evidence: "terminal_evidence",
  failure_reason: "none",
  next: "none",
} as const;

const health = (trigger: RuntimeHealth["trigger"]): RuntimeHealth => ({
  overall_state: "healthy",
  trigger,
  model: healthy,
  communication: healthy,
  execution: healthy,
  files: healthy,
  permissions: healthy,
});

it("keeps a health trigger change from inserting a registration barrier between Context starts", async () => {
  const gateway = createTestRunnerGateway();
  const peer = new RecordingPeer();
  const send = vi.spyOn(peer, "send");
  const touch = vi.spyOn(testRegistryOf(gateway), "touch");
  const connection = await acceptReadyConnection(
    gateway,
    peer,
    contextHello(),
    defaultAgentPlacement({ workspaceGrantId: "grant-owner" }),
  );
  const report = (revision: number, runtime: RuntimeDiagnostic) =>
    connection.receive({
      type: "runner.runtime_diagnostics",
      protocol_version: "2",
      runner_id: "runner-local",
      sent_at: "2026-07-29T00:00:15.000Z",
      revision,
      runtime_diagnostics: [runtime],
    });
  try {
    const [codex] = runtimeDiagnostics();
    await report(2, { ...codex, health: health("startup") });
    expect(peer.registrationSnapshots).toHaveLength(2);
    send.mockClear();

    // Leave A unacknowledged, as when the Daemon is still pulling its View.
    // Each awaited send/receive fixes the wire order without a scheduling race.
    const context = localContextViewIdentity();
    const a = await gateway.startOperation(contextRunTarget(context));
    void a.result.catch(() => undefined);
    const switched = { ...codex, health: health("runtime_switch") };
    await report(3, switched);
    const b = await gateway.startOperation(
      contextRunTarget({
        ...context,
        executionContextKey: "context-b",
        runtimeInstanceId: "runtime-b",
      }),
    );
    void b.result.catch(() => undefined);
    expect(send.mock.calls.map(([frame]) => frame.type)).toEqual([
      "operation.start",
      "operation.start",
    ]);
    expect(touch).toHaveBeenCalledWith(
      "runner-local",
      expect.objectContaining({ runtimeDiagnostics: [switched] }),
    );

    // A change inside the health report itself still crosses the barrier.
    await report(4, {
      ...codex,
      health: { ...health("manual"), overall_state: "unknown" },
    });
    expect(peer.registrationSnapshots.at(-1)?.registrations).toMatchObject([
      {
        observation: {
          revision: 4,
          runtime_diagnostics: { health: { overall_state: "unknown" } },
        },
      },
    ]);

    // Authentication changes require a snapshot even if the registration
    // stays online and the health trigger also changes.
    await report(5, {
      ...runtimeDiagnostics({
        ready: [],
        authenticationRequired: ["codex"],
      })[0],
      health: { ...health("automatic"), overall_state: "unknown" },
    });
    expect(peer.registrationSnapshots).toHaveLength(4);
    expect(peer.registrationSnapshots.at(-1)?.registrations).toMatchObject([
      {
        observation: {
          revision: 5,
          runtime_diagnostics: { status: "authentication_required" },
        },
      },
    ]);
  } finally {
    gateway.close();
  }
});
