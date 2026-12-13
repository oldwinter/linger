import { describe, expect, it, vi } from "vitest";
import { createTestRunnerGateway } from "../test-support/runner-gateway.js";
import { runtimeDiagnostics } from "./runtime-diagnostics-fixture.js";
import {
  authenticatedPrincipal,
  hello,
  RecordingPeer,
} from "./runner-gateway-fixtures.js";

describe("RunnerGateway runtime readiness", () => {
  it("tracks per-runtime readiness across connect, runtime_diagnostics updates, and disconnect", async () => {
    const gateway = createTestRunnerGateway({ heartbeatIntervalMs: 1_000 });
    const ready = vi.fn();
    gateway.subscribeLocalComputerReady(ready);

    expect(gateway.isLocalComputerRuntimeReady("runner-local", "codex")).toBe(
      false,
    );

    const connection = await gateway.acceptConnection(
      authenticatedPrincipal(),
      {
        ...hello(),
        runtimes: ["pi"],
        runtime_diagnostics: runtimeDiagnostics({ ready: ["pi"] }),
      },
      new RecordingPeer(),
    );
    expect(ready).toHaveBeenCalledTimes(1);
    expect(gateway.isLocalComputerExecutionReady("runner-local")).toBe(true);
    expect(gateway.isLocalComputerRuntimeReady("runner-local", "pi")).toBe(
      true,
    );
    expect(
      gateway.isLocalComputerRuntimeReady("runner-local", "antigravity"),
    ).toBe(false);

    await connection.receive({
      type: "runner.runtime_diagnostics",
      protocol_version: "2",
      runner_id: "runner-local",
      sent_at: "2026-07-29T00:00:15.000Z",
      revision: 1,
      runtime_diagnostics: runtimeDiagnostics({
        ready: ["pi", "antigravity"],
      }),
    });
    expect(ready).toHaveBeenCalledTimes(2);
    expect(
      gateway.isLocalComputerRuntimeReady("runner-local", "antigravity"),
    ).toBe(true);

    connection.disconnect();
    expect(
      gateway.isLocalComputerRuntimeReady("runner-local", "antigravity"),
    ).toBe(false);
  });

  it("notifies ready listeners when diagnostics transition authentication_required to ready or populate empty models", async () => {
    const gateway = createTestRunnerGateway({ heartbeatIntervalMs: 1_000 });
    const ready = vi.fn();
    gateway.subscribeLocalComputerReady(ready);

    const connection = await gateway.acceptConnection(
      authenticatedPrincipal(),
      {
        ...hello(),
        runtimes: ["codex", "antigravity"],
        runtime_diagnostics: runtimeDiagnostics({
          ready: ["codex"],
          authenticationRequired: ["antigravity"],
        }),
      },
      new RecordingPeer(),
    );
    expect(ready).toHaveBeenCalledTimes(1);

    // Same runtimes list, but antigravity transitions from authentication_required -> ready with empty models.
    const emptyModelReady = runtimeDiagnostics({
      ready: ["codex", "antigravity"],
    }).map((diagnostic) =>
      diagnostic.type === "antigravity"
        ? { ...diagnostic, models: [] }
        : diagnostic,
    ) as typeof hello extends () => infer H
      ? H extends { runtime_diagnostics: infer D }
        ? D
        : never
      : never;
    await connection.receive({
      type: "runner.runtime_diagnostics",
      protocol_version: "2",
      runner_id: "runner-local",
      sent_at: "2026-07-29T00:00:10.000Z",
      revision: 1,
      runtime_diagnostics: emptyModelReady,
    });
    expect(ready).toHaveBeenCalledTimes(2);

    // Same runtimes list, now antigravity models populate from 0 -> 1.
    await connection.receive({
      type: "runner.runtime_diagnostics",
      protocol_version: "2",
      runner_id: "runner-local",
      sent_at: "2026-07-29T00:00:20.000Z",
      revision: 2,
      runtime_diagnostics: runtimeDiagnostics({
        ready: ["codex", "antigravity"],
      }),
    });
    expect(ready).toHaveBeenCalledTimes(3);

    // Repeating an identical ready diagnostics update does not spuriously re-notify.
    await connection.receive({
      type: "runner.runtime_diagnostics",
      protocol_version: "2",
      runner_id: "runner-local",
      sent_at: "2026-07-29T00:00:30.000Z",
      revision: 3,
      runtime_diagnostics: runtimeDiagnostics({
        ready: ["codex", "antigravity"],
      }),
    });
    expect(ready).toHaveBeenCalledTimes(3);

    connection.disconnect();
  });
});
