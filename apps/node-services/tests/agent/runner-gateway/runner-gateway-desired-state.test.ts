import { afterEach, describe, expect, it, vi } from "vitest";

import type {
  AgentRunnerEnsure,
  AgentRunnerRemove,
  AgentRunnerSnapshot,
  AgentToDaemonEnvelope,
  DaemonToAgentEnvelope,
  RunnerHello,
  RuntimeConfig,
  RuntimeHealth,
} from "@linger/wire-contracts/runner-gateway/types";

import {
  RunnerGatewayProtocolError,
  RunnerWorkspaceGrantReadOnlyError,
  RunnerWorkspaceGrantUnavailableError,
  type RunnerGatewayConnection,
  type RunnerGatewayPeer,
} from "../../../src/agent/runner-gateway/runner-gateway.js";
import { AgentRunnerDesiredState } from "../../../src/agent/runner-gateway/agent-runner-desired-state.js";
import { AgentRunnerLifecycle } from "../../../src/agent/runner-gateway/agent-runner-lifecycle.js";
import { RemoteCodexProvider } from "../../../src/agent/runner-gateway/remote-codex-provider.js";
import {
  LocalAgentRunnerReadinessError,
  LocalRuntimeAdmissionUnavailableError,
  LocalRuntimeAuthenticationRequiredError,
} from "../../../src/agent/runner-gateway/local-computer-management.js";
import { setAgentLogOptions } from "../../../src/agent/observability/agent-log.js";
import {
  createTestRunnerGateway,
  testRegistrationId,
  testRegistryOf,
} from "../test-support/runner-gateway.js";
import { placeAgent } from "./runner-gateway-fixtures.js";
import { runtimeDiagnostics } from "./runtime-diagnostics-fixture.js";
import { readyContextScope } from "../test-support/ready-context-view.js";
import {
  CURRENT_RUNNER_CAPABILITIES,
  currentRunnerIdentity,
} from "../test-support/runner-capabilities.js";

type AgentRunnerOutcome = Extract<
  DaemonToAgentEnvelope,
  { readonly connection_epoch: number; readonly runner_revision: number }
>;

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  setAgentLogOptions();
  vi.restoreAllMocks();
});

async function flushEventLoopTurns(turns = 6): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

class RecordingPeer implements RunnerGatewayPeer {
  readonly sent: AgentToDaemonEnvelope[] = [];
  readonly allSent: AgentToDaemonEnvelope[] = [];
  readonly closed: Array<{ code: number; reason: string }> = [];

  async send(envelope: AgentToDaemonEnvelope): Promise<void> {
    this.allSent.push(envelope);
    // Every hello gets a Registration snapshot; these tests inspect the
    // desired-state commands around it.
    if (envelope.type === "runtime.registration.snapshot") return;
    this.sent.push(envelope);
  }

  close(code: number, reason: string): void {
    this.closed.push({ code, reason });
  }
}

const loggedWarningEvents = (output: {
  readonly mock: { readonly calls: readonly unknown[][] };
}): string[] =>
  output.mock.calls.flatMap(([line]) => {
    try {
      const entry = JSON.parse(String(line)) as { event?: unknown };
      return typeof entry.event === "string" ? [entry.event] : [];
    } catch {
      return [];
    }
  });

const principal = () => ({
  runnerId: "computer-local",
  credentialGeneration: 0,
  tenantOwners: [{ tenantId: "tenant-acme", ownerActorId: "actor-alice" }],
});

const hello = (
  agentRunners: RunnerHello["agent_runners"] = [],
  activeOperations: RunnerHello["active_operations"] = [],
): RunnerHello => ({
  type: "runner.hello",
  platform: "darwin",
  protocol_version: "2",
  daemon_version: "0.87.0",
  ...currentRunnerIdentity(),
  capabilities: [...CURRENT_RUNNER_CAPABILITIES],
  runner_id: "computer-local",
  connection_nonce: "nonce-1",
  sent_at: "2026-07-30T00:00:00.000Z",
  capacity: 2,
  runtimes: ["codex", "claude"],
  runtime_diagnostics: runtimeDiagnostics({ ready: ["codex", "claude"] }),
  workspace_grants: [
    {
      grant_id: "grant-repo",
      tenant_id: "tenant-acme",
      mode: "workspace-write",
      scope: "owner",
    },
    {
      grant_id: "grant-readonly",
      tenant_id: "tenant-acme",
      mode: "workspace-write",
      scope: "owner",
    },
  ],
  agent_runners: agentRunners,
  active_operations: activeOperations,
});

const placement = (
  overrides: Partial<{
    agentId: string;
    workspaceGrantId: string;
    assignmentRevision: number;
    runtime: RuntimeConfig;
  }> = {},
) => {
  const runtime = overrides.runtime ?? { type: "codex" as const };
  return {
    computerId: "computer-local",
    tenantId: "tenant-acme",
    agentId: "agent-reviewer",
    workspaceGrantId: "grant-repo",
    runtime,
    registrationId: testRegistrationId(runtime.type),
    assignmentRevision: 1,
    ...overrides,
  };
};

const localRequirement = (
  agentId: string,
  overrides: Partial<{
    computerId: string;
    runtimeType: "codex" | "claude" | "antigravity" | "dsh";
    modelId: string;
    assignmentRevision: number;
  }> = {},
) => ({
  placement: {
    type: "local" as const,
    tenantId: "tenant-acme",
    ownerActorId: "actor-alice",
    computerId: overrides.computerId ?? "computer-local",
    runtimeType: overrides.runtimeType ?? ("codex" as const),
    workspaceGrantId: "grant-repo",
    assignmentRevision: overrides.assignmentRevision ?? 1,
  },
  modelId: overrides.modelId ?? `${overrides.runtimeType ?? "codex"}-default`,
  agentId,
});

const operationTarget = (
  overrides: Partial<{
    agentId: string;
    workspaceGrantId: string;
    runtime: RuntimeConfig;
  }> = {},
) => ({
  tenantId: "tenant-acme",
  ownerActorId: "actor-alice",
  runnerId: "computer-local",
  ...readyContextScope(overrides.agentId),
  agentId: overrides.agentId ?? "agent-reviewer",
  workspaceGrantId: overrides.workspaceGrantId ?? "grant-repo",
  request: {
    kind: "run.start" as const,
    runtime: overrides.runtime ?? { type: "codex" as const },
    session_options: { thread_name: "Reviewer" },
    session: { threadId: "" },
    input: { type: "text" as const, text: "hello" },
    run_context: { execution_run_ref: "run-1", source_inbox_ids: [] },
    run_resources: { mcp_servers: [] },
  },
});

const runnerOutcome = (
  command: AgentRunnerEnsure | AgentRunnerRemove,
  outcome:
    | { type: "agent_runner.state"; state: "ready"; runner_pid: number }
    | { type: "agent_runner.state"; state: "removed" }
    | {
        type: "agent_runner.state";
        state: "failed";
        error: {
          code: "agent_runner_lifecycle_failed";
          message: string;
          retryable: boolean;
        };
      },
): AgentRunnerOutcome =>
  ({
    protocol_version: command.protocol_version,
    command_id: command.command_id,
    runner_id: command.runner_id,
    tenant_id: command.tenant_id,
    ...(command.registration_id
      ? {
          registration_id: command.registration_id,
          assignment_revision: command.assignment_revision,
        }
      : {}),
    agent_id: command.agent_id,
    connection_epoch: command.connection_epoch,
    runner_revision: command.runner_revision,
    ...outcome,
  }) as AgentRunnerOutcome;

const commands = <T extends "agent_runner.ensure" | "agent_runner.remove">(
  peer: RecordingPeer,
  type: T,
) =>
  peer.sent.filter((frame) => frame.type === type) as Extract<
    AgentToDaemonEnvelope,
    { type: T }
  >[];

const requireCommand = <
  T extends "agent_runner.ensure" | "agent_runner.remove",
>(
  peer: RecordingPeer,
  type: T,
) => {
  const command = commands(peer, type).at(-1);
  if (!command) throw new Error(`Expected ${type}`);
  return command;
};

const acknowledgeReady = (
  connection: RunnerGatewayConnection,
  command: AgentRunnerEnsure,
): Promise<void> =>
  connection.receive(
    runnerOutcome(command, {
      type: "agent_runner.state",
      state: "ready",
      runner_pid: 101,
    }),
  );

const acknowledgeRemoved = (
  connection: RunnerGatewayConnection,
  command: AgentRunnerRemove,
): Promise<void> =>
  connection.receive(
    runnerOutcome(command, { type: "agent_runner.state", state: "removed" }),
  );

const readyRunner = (
  agentId: string,
  runnerRevision: number,
  registrationId = testRegistrationId("codex"),
): AgentRunnerSnapshot => ({
  runner_id: "computer-local",
  tenant_id: "tenant-acme",
  agent_id: agentId,
  runner_revision: runnerRevision,
  state: "ready",
  runtime: { type: "codex" },
  workspace_grant_id: "grant-repo",
  runner_pid: 303,
  registration_id: registrationId,
  assignment_revision: 1,
});

describe("Agent Runner desired state computed at connect", () => {
  it("ensures each Agent TeamHub places on the Computer and removes every other Runner it reports", () => {
    const desired = new AgentRunnerDesiredState();
    desired.reconnect(
      "computer-local",
      [
        placement({ agentId: "agent-held" }),
        placement({ agentId: "agent-new" }),
        placement({ agentId: "agent-changed", assignmentRevision: 2 }),
      ],
      [
        readyRunner("agent-held", 4),
        readyRunner("agent-changed", 2),
        readyRunner("agent-left", 7),
        {
          runner_id: "computer-local",
          tenant_id: "tenant-acme",
          agent_id: "agent-gone",
          runner_revision: 3,
          state: "removed",
        },
      ],
    );
    const sent = desired.snapshotCommands({
      computerId: "computer-local",
      connectionEpoch: 1,
      createId: () => "command",
    });
    // A Runner the Computer already holds as placed is not sent again.
    expect(
      sent.map(({ type, agent_id, runner_revision }) => ({
        type,
        agent_id,
        runner_revision,
      })),
    ).toEqual([
      {
        type: "agent_runner.ensure",
        agent_id: "agent-changed",
        runner_revision: 3,
      },
      {
        type: "agent_runner.remove",
        agent_id: "agent-gone",
        runner_revision: 4,
      },
      {
        type: "agent_runner.remove",
        agent_id: "agent-left",
        runner_revision: 8,
      },
      {
        type: "agent_runner.ensure",
        agent_id: "agent-new",
        runner_revision: 1,
      },
    ]);
    expect(desired.places("computer-local", "tenant-acme", "agent-held")).toBe(
      true,
    );
    expect(desired.places("computer-local", "tenant-acme", "agent-left")).toBe(
      false,
    );
  });

  it("keeps a revision this process sent above what a reconnecting Computer reports", () => {
    const desired = new AgentRunnerDesiredState();
    desired.reconnect("computer-local", [placement()], []);
    desired.ensure(placement({ runtime: { type: "claude" } }));
    desired.reconnect(
      "computer-local",
      [placement()],
      [readyRunner("agent-reviewer", 1)],
    );
    // Revision 2 was sent for Claude and may have reached the Computer.
    expect(
      desired.snapshotCommands({
        computerId: "computer-local",
        connectionEpoch: 2,
        createId: () => "command",
      }),
    ).toEqual([
      expect.objectContaining({
        type: "agent_runner.ensure",
        runner_revision: 3,
        runtime: { type: "codex" },
      }),
    ]);
  });
});

describe("RunnerGateway Agent Runner lifecycle", () => {
  it("notifies readiness only after the connection's Agent Runners are reconciled", async () => {
    const gateway = createTestRunnerGateway({ heartbeatIntervalMs: 1_000 });
    placeAgent(gateway, placement());
    const readyComputers: string[] = [];
    const unsubscribe = gateway.subscribeLocalComputerReady((computerId) => {
      readyComputers.push(computerId);
    });
    const peer = new RecordingPeer();
    const connection = await gateway.acceptConnection(
      principal(),
      hello(),
      peer,
    );

    expect(readyComputers).toEqual([]);
    await expect(gateway.startOperation(operationTarget())).rejects.toThrow(
      "not yet reconciled",
    );
    const ensure = requireCommand(peer, "agent_runner.ensure");
    expect(peer.sent.map(({ type }) => type)).toEqual([
      "runner.welcome",
      "agent_runner.ensure",
    ]);
    expect(ensure).toMatchObject({
      connection_epoch: 1,
      runner_revision: 1,
      runtime: { type: "codex" },
      workspace_grant_id: "grant-repo",
      registration_id: testRegistrationId("codex"),
      assignment_revision: 1,
    });
    await acknowledgeReady(connection, ensure);
    expect(readyComputers).toEqual(["computer-local"]);
    await expect(
      gateway.startOperation(operationTarget()),
    ).resolves.toMatchObject({ operationId: expect.any(String) });
    expect(peer.sent.at(-1)).toMatchObject({
      type: "operation.start",
      connection_epoch: 1,
      runner_revision: 1,
    });
    unsubscribe();
  });

  it("holds placements during the initial diagnostics backfill and resumes queued readiness", async () => {
    vi.stubEnv("AGENT_LOG_LEVEL", "info");
    setAgentLogOptions({ format: "json" });
    const warningOutput = vi
      .spyOn(console, "warn")
      .mockImplementation(() => undefined);
    const gateway = createTestRunnerGateway({ heartbeatIntervalMs: 1_000 });
    placeAgent(gateway, placement({ runtime: { type: "antigravity" } }));
    const peer = new RecordingPeer();
    const connection = await gateway.acceptConnection(
      principal(),
      {
        ...hello(),
        daemon_version: "dev",
        runtimes: ["codex"],
        runtime_diagnostics: runtimeDiagnostics({ ready: ["codex"] }),
      },
      peer,
    );

    await connection.receive({
      type: "runner.runtime_diagnostics",
      protocol_version: "2",
      runner_id: "computer-local",
      sent_at: "2026-07-30T00:00:01.000Z",
      revision: 1,
      runtime_diagnostics: runtimeDiagnostics({ ready: ["codex"] }),
      runtime_diagnostics_pending: true,
    });
    let settled = false;
    const readiness = gateway
      .ensureReadyLocalAgentRunner(
        localRequirement("agent-reviewer", { runtimeType: "antigravity" }),
      )
      .finally(() => {
        settled = true;
      });
    await flushEventLoopTurns();
    expect(settled).toBe(false);
    expect(peer.sent.some(({ type }) => type === "agent_runner.ensure")).toBe(
      false,
    );

    await connection.receive({
      type: "runner.local_models",
      protocol_version: "2",
      runner_id: "computer-local",
      sent_at: "2026-07-30T00:00:03.000Z",
      revision: 1,
      local_models: {
        available: true,
        observed_at: "2026-07-30T00:00:03.000Z",
        tool_version: "test",
        pools: [],
        models: [],
      },
    });

    await connection.receive({
      type: "runner.runtime_diagnostics",
      protocol_version: "2",
      runner_id: "computer-local",
      sent_at: "2026-07-30T00:00:05.000Z",
      revision: 2,
      runtime_diagnostics: runtimeDiagnostics({
        ready: ["codex", "antigravity"],
      }),
      runtime_diagnostics_pending: false,
    });
    const ensure = await vi.waitFor(() =>
      requireCommand(peer, "agent_runner.ensure"),
    );
    const registrationSnapshotIndex = Math.max(
      ...peer.allSent.reduce<number[]>((indices, frame, index) => {
        if (frame.type === "runtime.registration.snapshot") indices.push(index);
        return indices;
      }, []),
    );
    const ensureIndex = peer.allSent.findIndex(
      (frame) => frame.type === "agent_runner.ensure",
    );
    expect(registrationSnapshotIndex).toBeGreaterThanOrEqual(0);
    expect(registrationSnapshotIndex).toBeLessThan(ensureIndex);
    await acknowledgeReady(connection, ensure);
    await expect(readiness).resolves.toBe(1);
    expect(loggedWarningEvents(warningOutput)).not.toContain(
      "runner.placement.unavailable",
    );
  });

  it("releases the diagnostics barrier on timeout and reports the real missing placement", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    vi.stubEnv("AGENT_LOG_LEVEL", "info");
    setAgentLogOptions({ format: "json" });
    const warningOutput = vi
      .spyOn(console, "warn")
      .mockImplementation(() => undefined);
    const gateway = createTestRunnerGateway({
      heartbeatIntervalMs: 1_000,
      initialRuntimeDiagnosticsSyncTimeoutMs: 20,
    });
    placeAgent(gateway, placement({ runtime: { type: "antigravity" } }));
    const peer = new RecordingPeer();
    const connection = await gateway.acceptConnection(
      principal(),
      {
        ...hello(),
        daemon_version: "dev",
        runtimes: ["codex"],
        runtime_diagnostics: runtimeDiagnostics({ ready: ["codex"] }),
      },
      peer,
    );

    let rejectedError: unknown;
    let settled = false;
    const readiness = gateway
      .ensureReadyLocalAgentRunner(
        localRequirement("agent-reviewer", { runtimeType: "antigravity" }),
      )
      .catch((error: unknown) => {
        rejectedError = error;
      })
      .finally(() => {
        settled = true;
      });
    await flushEventLoopTurns();
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(19);
    await flushEventLoopTurns();
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await readiness;
    expect(rejectedError).toBeInstanceOf(LocalRuntimeAdmissionUnavailableError);
    expect(peer.closed).toHaveLength(0);
    const warningEvents = loggedWarningEvents(warningOutput);
    expect(warningEvents).toContain(
      "runner.connection.runtime_diagnostics_sync_timeout",
    );
    expect(warningEvents).toContain("runner.placement.unavailable");
    connection.disconnect();
  });

  it("treats omitted pending as legacy only before an explicit true", async () => {
    const frame = (
      revision: number,
      pending?: boolean,
      ready: readonly ("codex" | "antigravity")[] = ["codex"],
    ) => ({
      type: "runner.runtime_diagnostics" as const,
      protocol_version: "2" as const,
      runner_id: "computer-local",
      sent_at: `2026-07-30T00:00:0${revision}.000Z`,
      revision,
      runtime_diagnostics: runtimeDiagnostics({ ready }),
      ...(pending === undefined
        ? {}
        : { runtime_diagnostics_pending: pending }),
    });

    const legacyGateway = createTestRunnerGateway({
      heartbeatIntervalMs: 1_000,
    });
    placeAgent(
      legacyGateway,
      placement({
        agentId: "agent-legacy-undefined",
        runtime: { type: "antigravity" },
      }),
    );
    const legacyPeer = new RecordingPeer();
    const legacyConnection = await legacyGateway.acceptConnection(
      principal(),
      {
        ...hello(),
        daemon_version: "dev",
        runtimes: ["codex"],
        runtime_diagnostics: runtimeDiagnostics({ ready: ["codex"] }),
      },
      legacyPeer,
    );
    const legacyBarrier =
      legacyGateway.awaitInitialRuntimeDiagnostics("computer-local");
    const legacyReadiness = legacyGateway.ensureReadyLocalAgentRunner(
      localRequirement("agent-legacy-undefined", {
        runtimeType: "antigravity",
      }),
    );
    await legacyConnection.receive(frame(1));
    await expect(legacyBarrier).resolves.toBeUndefined();
    await expect(legacyReadiness).rejects.toBeInstanceOf(
      LocalRuntimeAdmissionUnavailableError,
    );
    legacyConnection.disconnect();

    const gateway = createTestRunnerGateway({ heartbeatIntervalMs: 1_000 });
    placeAgent(
      gateway,
      placement({
        agentId: "agent-antigravity",
        runtime: { type: "antigravity" },
      }),
    );
    const peer = new RecordingPeer();
    const connection = await gateway.acceptConnection(
      principal(),
      {
        ...hello(),
        daemon_version: "dev",
        runtimes: ["codex"],
        runtime_diagnostics: runtimeDiagnostics({ ready: ["codex"] }),
      },
      peer,
    );
    await connection.receive(frame(1, true));
    let barrierSettled = false;
    const computerWideBarrier = gateway
      .awaitInitialRuntimeDiagnostics("computer-local")
      .finally(() => {
        barrierSettled = true;
      });
    const readiness = gateway.ensureReadyLocalAgentRunner(
      localRequirement("agent-antigravity", { runtimeType: "antigravity" }),
    );
    await connection.receive(frame(2));
    await flushEventLoopTurns();
    expect(barrierSettled).toBe(false);
    expect(peer.sent.some(({ type }) => type === "agent_runner.ensure")).toBe(
      false,
    );
    await connection.receive(frame(3, false, ["codex", "antigravity"]));
    await expect(computerWideBarrier).resolves.toBeUndefined();
    const ensure = await vi.waitFor(() =>
      requireCommand(peer, "agent_runner.ensure"),
    );
    await acknowledgeReady(connection, ensure);
    await expect(readiness).resolves.toBe(1);
    connection.disconnect();
  });

  it("isolates ready runtimes from backfilling runtimes during initial diagnostics sync without false unavailable warnings", async () => {
    vi.stubEnv("AGENT_LOG_LEVEL", "info");
    setAgentLogOptions({ format: "json" });
    const warningOutput = vi
      .spyOn(console, "warn")
      .mockImplementation(() => undefined);
    const gateway = createTestRunnerGateway({
      heartbeatIntervalMs: 1_000,
      initialRuntimeDiagnosticsSyncTimeoutMs: 10_000,
    });
    placeAgent(
      gateway,
      placement({ agentId: "agent-codex", runtime: { type: "codex" } }),
    );
    placeAgent(
      gateway,
      placement({ agentId: "agent-agy", runtime: { type: "antigravity" } }),
    );
    placeAgent(
      gateway,
      placement({ agentId: "agent-claude", runtime: { type: "claude" } }),
    );
    const peer = new RecordingPeer();
    const connection = await gateway.acceptConnection(
      principal(),
      {
        ...hello(),
        daemon_version: "dev",
        runtimes: ["codex"],
        runtime_diagnostics: runtimeDiagnostics({ ready: ["codex"] }),
      },
      peer,
    );

    // Ready Codex reconciles immediately on connect while backfilling runtimes
    // stay deferred with zero false placement.unavailable warnings.
    const codexEnsure = commands(peer, "agent_runner.ensure");
    expect(codexEnsure.map((cmd) => cmd.agent_id)).toEqual(["agent-codex"]);
    expect(loggedWarningEvents(warningOutput)).not.toContain(
      "runner.placement.unavailable",
    );
    await acknowledgeReady(connection, codexEnsure[0]!);
    expect(
      gateway.isLocalRuntimeExecutionReady("computer-local", "codex"),
    ).toBe(true);
    expect(
      gateway.isLocalRuntimeExecutionReady("computer-local", "antigravity"),
    ).toBe(false);

    // Even after runtime_diagnostics_pending: true arrives, ready Codex must
    // return immediately from awaitInitialRuntimeDiagnostics, ensureReady, and
    // startOperation without advancing past the 10s barrier timer.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    await connection.receive({
      type: "runner.runtime_diagnostics",
      protocol_version: "2",
      runner_id: "computer-local",
      sent_at: "2026-07-30T00:00:01.000Z",
      revision: 1,
      runtime_diagnostics: runtimeDiagnostics({ ready: ["codex"] }),
      runtime_diagnostics_pending: true,
    });

    const codexWaitController = new AbortController();
    await expect(
      gateway.awaitInitialRuntimeDiagnostics(
        "computer-local",
        codexWaitController.signal,
        "codex",
      ),
    ).resolves.toBeUndefined();
    await expect(
      gateway.ensureReadyLocalAgentRunner(
        localRequirement("agent-codex", { runtimeType: "codex" }),
      ),
    ).resolves.toBe(1);
    await expect(
      gateway.startOperation(
        operationTarget({
          agentId: "agent-codex",
          runtime: { type: "codex" },
        }),
      ),
    ).resolves.toMatchObject({ operationId: expect.any(String) });

    // Simultaneously, still-pending runtimes and unscoped waits remain parked
    // without emitting runner.placement.unavailable warnings.
    let agyBarrierSettled = false;
    const agyBarrier = gateway
      .awaitInitialRuntimeDiagnostics(
        "computer-local",
        undefined,
        "antigravity",
      )
      .finally(() => {
        agyBarrierSettled = true;
      });
    let agyReadySettled = false;
    const agyReadiness = gateway
      .ensureReadyLocalAgentRunner(
        localRequirement("agent-agy", { runtimeType: "antigravity" }),
      )
      .finally(() => {
        agyReadySettled = true;
      });
    let claudeBarrierSettled = false;
    const claudeBarrier = gateway
      .awaitInitialRuntimeDiagnostics("computer-local", undefined, "claude")
      .finally(() => {
        claudeBarrierSettled = true;
      });
    let computerWideSettled = false;
    const computerWideBarrier = gateway
      .awaitInitialRuntimeDiagnostics("computer-local")
      .finally(() => {
        computerWideSettled = true;
      });

    await vi.advanceTimersByTimeAsync(1_000);
    await flushEventLoopTurns();
    expect(agyBarrierSettled).toBe(false);
    expect(agyReadySettled).toBe(false);
    expect(claudeBarrierSettled).toBe(false);
    expect(computerWideSettled).toBe(false);
    expect(
      commands(peer, "agent_runner.ensure").map((cmd) => cmd.agent_id),
    ).toEqual(["agent-codex"]);
    expect(loggedWarningEvents(warningOutput)).not.toContain(
      "runner.placement.unavailable",
    );

    // Partial backfill update makes Antigravity ready while Claude is still
    // pending: Antigravity unblocks immediately after its registration snapshot,
    // while Claude and the unscoped computer-wide waiter stay parked.
    await connection.receive({
      type: "runner.runtime_diagnostics",
      protocol_version: "2",
      runner_id: "computer-local",
      sent_at: "2026-07-30T00:00:02.000Z",
      revision: 2,
      runtime_diagnostics: runtimeDiagnostics({
        ready: ["codex", "antigravity"],
      }),
      runtime_diagnostics_pending: true,
    });
    await expect(agyBarrier).resolves.toBeUndefined();
    const agyEnsure = await vi.waitFor(() => {
      const found = commands(peer, "agent_runner.ensure").find(
        (cmd) => cmd.agent_id === "agent-agy",
      );
      if (!found) throw new Error("expected agent-agy ensure");
      return found;
    });
    const lastRegistrationIndex = Math.max(
      ...peer.allSent.reduce<number[]>((indices, frame, index) => {
        if (frame.type === "runtime.registration.snapshot") indices.push(index);
        return indices;
      }, []),
    );
    const agyEnsureIndex = peer.allSent.findIndex(
      (frame) =>
        frame.type === "agent_runner.ensure" && frame.agent_id === "agent-agy",
    );
    expect(lastRegistrationIndex).toBeLessThan(agyEnsureIndex);
    await acknowledgeReady(connection, agyEnsure);
    await expect(agyReadiness).resolves.toBe(1);

    await vi.advanceTimersByTimeAsync(1_000);
    await flushEventLoopTurns();
    expect(claudeBarrierSettled).toBe(false);
    expect(computerWideSettled).toBe(false);
    expect(
      commands(peer, "agent_runner.ensure").some(
        (cmd) => cmd.agent_id === "agent-claude",
      ),
    ).toBe(false);

    // Final backfill frame releases Claude and computer-wide waiters.
    await connection.receive({
      type: "runner.runtime_diagnostics",
      protocol_version: "2",
      runner_id: "computer-local",
      sent_at: "2026-07-30T00:00:03.000Z",
      revision: 3,
      runtime_diagnostics: runtimeDiagnostics({
        ready: ["codex", "antigravity", "claude"],
      }),
      runtime_diagnostics_pending: false,
    });
    await expect(claudeBarrier).resolves.toBeUndefined();
    await expect(computerWideBarrier).resolves.toBeUndefined();
    const claudeEnsure = await vi.waitFor(() => {
      const found = commands(peer, "agent_runner.ensure").find(
        (cmd) => cmd.agent_id === "agent-claude",
      );
      if (!found) throw new Error("expected agent-claude ensure");
      return found;
    });
    await acknowledgeReady(connection, claudeEnsure);
    expect(loggedWarningEvents(warningOutput)).not.toContain(
      "runner.placement.unavailable",
    );
    connection.disconnect();
  });

  it("cleans up runtime-scoped initial diagnostics waiters on abort and disconnect without leaks", async () => {
    const gateway = createTestRunnerGateway({
      heartbeatIntervalMs: 1_000,
      initialRuntimeDiagnosticsSyncTimeoutMs: 10_000,
    });
    const peer = new RecordingPeer();
    const connection = await gateway.acceptConnection(
      principal(),
      {
        ...hello(),
        daemon_version: "dev",
        runtimes: ["codex"],
        runtime_diagnostics: runtimeDiagnostics({ ready: ["codex"] }),
      },
      peer,
    );

    // 1. Pre-aborted signal rejects immediately for a pending runtime.
    const preAborted = new AbortController();
    const preReason = new Error("already aborted");
    preAborted.abort(preReason);
    await expect(
      gateway.awaitInitialRuntimeDiagnostics(
        "computer-local",
        preAborted.signal,
        "antigravity",
      ),
    ).rejects.toBe(preReason);

    // 2. Mid-wait abort cleans up listeners and rejects without poisoning retry.
    const abortController = new AbortController();
    const abortRemoveSpy = vi.spyOn(
      abortController.signal,
      "removeEventListener",
    );
    const abortReason = new Error("caller cancelled");
    const waitingBarrier = gateway.awaitInitialRuntimeDiagnostics(
      "computer-local",
      abortController.signal,
      "antigravity",
    );
    const waitingEnsure = gateway.ensureReadyLocalAgentRunner({
      ...localRequirement("agent-agy-abort", { runtimeType: "antigravity" }),
      signal: abortController.signal,
    });
    await flushEventLoopTurns();
    abortController.abort(abortReason);
    await expect(waitingBarrier).rejects.toBe(abortReason);
    await expect(waitingEnsure).rejects.toBe(abortReason);
    expect(abortRemoveSpy).toHaveBeenCalledWith("abort", expect.any(Function));

    // 3. Disconnect releases waiting promises, cleans up abort listeners, and
    // fails pending ensureReadyLocalAgentRunner with disconnected readiness error.
    const disconnectController = new AbortController();
    const disconnectRemoveSpy = vi.spyOn(
      disconnectController.signal,
      "removeEventListener",
    );
    const disconnectBarrier = gateway.awaitInitialRuntimeDiagnostics(
      "computer-local",
      disconnectController.signal,
      "antigravity",
    );
    const disconnectEnsure = gateway.ensureReadyLocalAgentRunner({
      ...localRequirement("agent-agy-disconnect", {
        runtimeType: "antigravity",
      }),
      signal: disconnectController.signal,
    });
    await flushEventLoopTurns();
    connection.disconnect();
    await expect(disconnectBarrier).resolves.toBeUndefined();
    await expect(disconnectEnsure).rejects.toThrow(
      LocalAgentRunnerReadinessError,
    );
    expect(disconnectRemoveSpy).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["touch", "retain"],
    ["touch", "revoke"],
    ["snapshot_send", "retain"],
    ["snapshot_send", "revoke"],
  ] as const)(
    "prevents stale connection diagnostics continuations from polluting a replacement connection during welcome (%s, %s antigravity)",
    async (pauseAt, antigravityMode) => {
      const healthyCheck = {
        state: "healthy",
        evidence: "terminal_evidence",
        failure_reason: "none",
        next: "none",
      } as const;
      const makeHealth = (
        trigger: RuntimeHealth["trigger"],
      ): RuntimeHealth => ({
        overall_state: "healthy",
        trigger,
        model: healthyCheck,
        communication: healthyCheck,
        execution: healthyCheck,
        files: healthyCheck,
        permissions: healthyCheck,
      });
      const diagnosticsWithCodexHealth = (
        ready: readonly ("codex" | "antigravity")[],
        trigger: RuntimeHealth["trigger"],
      ): RunnerHello["runtime_diagnostics"] =>
        runtimeDiagnostics({ ready }).map((diag) =>
          diag.type === "codex"
            ? { ...diag, health: makeHealth(trigger) }
            : diag,
        ) as unknown as RunnerHello["runtime_diagnostics"];

      const gateway = createTestRunnerGateway({
        heartbeatIntervalMs: 1_000,
        initialRuntimeDiagnosticsSyncTimeoutMs: 10_000,
      });
      placeAgent(
        gateway,
        placement({ agentId: "agent-codex", runtime: { type: "codex" } }),
      );
      placeAgent(
        gateway,
        placement({ agentId: "agent-agy", runtime: { type: "antigravity" } }),
      );
      const peer1 = new RecordingPeer();
      const conn1 = await gateway.acceptConnection(
        principal(),
        {
          ...hello(),
          daemon_version: "dev",
          runtimes: ["codex"],
          runtime_diagnostics: diagnosticsWithCodexHealth(["codex"], "startup"),
        },
        peer1,
      );
      const initialCodexEnsure = requireCommand(peer1, "agent_runner.ensure");
      expect(initialCodexEnsure.agent_id).toBe("agent-codex");
      await acknowledgeReady(conn1, initialCodexEnsure);

      // Advance diagnostics revision to 1 so a health.trigger-only update on
      // revision 2 exercises the touch-only continuation path cleanly.
      await conn1.receive({
        type: "runner.runtime_diagnostics",
        protocol_version: "2",
        runner_id: "computer-local",
        sent_at: "2026-07-30T00:00:01.000Z",
        revision: 1,
        runtime_diagnostics: diagnosticsWithCodexHealth(["codex"], "startup"),
        runtime_diagnostics_pending: true,
      });

      let markPaused!: () => void;
      const paused = new Promise<void>((resolve) => {
        markPaused = resolve;
      });
      let releasePaused!: () => void;
      const pauseGate = new Promise<void>((resolve) => {
        releasePaused = resolve;
      });

      if (pauseAt === "touch") {
        const registry = testRegistryOf(gateway);
        const originalTouch = registry.touch.bind(registry);
        vi.spyOn(registry, "touch").mockImplementationOnce(
          async (computerId, update) => {
            markPaused();
            await pauseGate;
            return originalTouch(computerId, update);
          },
        );
      } else {
        const originalSend = peer1.send.bind(peer1);
        vi.spyOn(peer1, "send").mockImplementation(async (envelope) => {
          if (envelope.type === "runtime.registration.snapshot") {
            markPaused();
            await pauseGate;
          }
          return originalSend(envelope);
        });
      }

      const staleReceive = conn1.receive({
        type: "runner.runtime_diagnostics",
        protocol_version: "2",
        runner_id: "computer-local",
        sent_at: "2026-07-30T00:00:02.000Z",
        revision: 2,
        runtime_diagnostics:
          pauseAt === "touch"
            ? diagnosticsWithCodexHealth(["codex"], "manual")
            : diagnosticsWithCodexHealth(["codex", "antigravity"], "startup"),
        runtime_diagnostics_pending: pauseAt === "touch",
      });
      await paused;

      if (antigravityMode === "revoke") {
        testRegistryOf(gateway).unplace("agent-agy");
      }

      // Connect replacement epoch 2 and pause mid-welcome before welcome write completes.
      let markWelcomePaused!: () => void;
      const welcomePaused = new Promise<void>((resolve) => {
        markWelcomePaused = resolve;
      });
      let releaseWelcome!: () => void;
      const welcomeGate = new Promise<void>((resolve) => {
        releaseWelcome = resolve;
      });
      const peer2 = new RecordingPeer();
      const originalPeer2Send = peer2.send.bind(peer2);
      vi.spyOn(peer2, "send").mockImplementation(async (envelope) => {
        await originalPeer2Send(envelope);
        if (envelope.type === "runner.welcome") {
          markWelcomePaused();
          await welcomeGate;
        }
      });

      const acceptingConn2 = gateway.acceptConnection(
        principal(),
        {
          ...hello(),
          daemon_version: "dev",
          runtimes: ["codex", "antigravity"],
          runtime_diagnostics: diagnosticsWithCodexHealth(
            ["codex", "antigravity"],
            "startup",
          ),
        },
        peer2,
      );
      await welcomePaused;

      // Resume epoch 1's paused continuation while epoch 2 is still mid-welcome.
      releasePaused();
      await staleReceive.catch(() => undefined);
      await flushEventLoopTurns();

      // Epoch 2 must NEVER receive agent_runner.ensure (or any other command)
      // before its own welcome completes.
      expect(peer2.allSent.map((frame) => frame.type)).toEqual([
        "runner.welcome",
      ]);

      // Completing epoch 2's welcome must succeed cleanly without throwing
      // "Agent Runner desired-state reconciliation is already active".
      releaseWelcome();
      const conn2 = await acceptingConn2;
      const expectedAgentIds =
        antigravityMode === "retain"
          ? ["agent-agy", "agent-codex"]
          : ["agent-codex"];
      expect(peer2.allSent.map((frame) => frame.type)).toEqual([
        "runner.welcome",
        "runtime.registration.snapshot",
        ...expectedAgentIds.map(() => "agent_runner.ensure"),
      ]);
      const epoch2Ensures = commands(peer2, "agent_runner.ensure");
      expect(epoch2Ensures.map((cmd) => cmd.agent_id)).toEqual(
        expectedAgentIds,
      );
      for (const cmd of epoch2Ensures) {
        await acknowledgeReady(conn2, cmd);
      }
      conn2.disconnect();
    },
  );

  it("resolves initial diagnostics waiters promptly with zero dangling abort listeners even when an outbound ensure write stalls", async () => {
    const trackAbortSignal = () => {
      const controller = new AbortController();
      const addSpy = vi.spyOn(controller.signal, "addEventListener");
      const removeSpy = vi.spyOn(controller.signal, "removeEventListener");
      return {
        controller,
        activeListeners: () =>
          addSpy.mock.calls.filter(([type]) => type === "abort").length -
          removeSpy.mock.calls.filter(([type]) => type === "abort").length,
      };
    };

    // Sub-case A: pending=false resolves claude, antigravity, and unscoped waiters
    // immediately (with 0 ms virtual time advanced) even when antigravity's outbound ensure write stalls.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    {
      const gateway = createTestRunnerGateway({
        heartbeatIntervalMs: 1_000,
        initialRuntimeDiagnosticsSyncTimeoutMs: 10_000,
      });
      placeAgent(
        gateway,
        placement({ agentId: "agent-agy", runtime: { type: "antigravity" } }),
      );
      placeAgent(
        gateway,
        placement({ agentId: "agent-claude", runtime: { type: "claude" } }),
      );
      const peer = new RecordingPeer();
      const connection = await gateway.acceptConnection(
        principal(),
        {
          ...hello(),
          daemon_version: "dev",
          runtimes: ["codex"],
          runtime_diagnostics: runtimeDiagnostics({ ready: ["codex"] }),
        },
        peer,
      );

      const claudeSignal = trackAbortSignal();
      const agySignal = trackAbortSignal();
      const unscopedSignal = trackAbortSignal();
      const claudeWaiter = gateway.awaitInitialRuntimeDiagnostics(
        "computer-local",
        claudeSignal.controller.signal,
        "claude",
      );
      const agyWaiter = gateway.awaitInitialRuntimeDiagnostics(
        "computer-local",
        agySignal.controller.signal,
        "antigravity",
      );
      const unscopedWaiter = gateway.awaitInitialRuntimeDiagnostics(
        "computer-local",
        unscopedSignal.controller.signal,
      );

      let markEnsureBlocked!: () => void;
      const ensureBlocked = new Promise<void>((resolve) => {
        markEnsureBlocked = resolve;
      });
      let releaseEnsure!: () => void;
      const ensureGate = new Promise<void>((resolve) => {
        releaseEnsure = resolve;
      });
      const origSend = peer.send.bind(peer);
      vi.spyOn(peer, "send").mockImplementation(async (envelope) => {
        if (envelope.type === "agent_runner.ensure") {
          markEnsureBlocked();
          await ensureGate;
        }
        return origSend(envelope);
      });

      const receivePromise = connection.receive({
        type: "runner.runtime_diagnostics",
        protocol_version: "2",
        runner_id: "computer-local",
        sent_at: "2026-07-30T00:00:01.000Z",
        revision: 1,
        runtime_diagnostics: runtimeDiagnostics({
          ready: ["codex", "antigravity", "claude"],
        }),
        runtime_diagnostics_pending: false,
      });
      await ensureBlocked;

      // Resolves synchronously on microtasks with zero timer advancement (barrier never fires).
      await Promise.all([claudeWaiter, agyWaiter, unscopedWaiter]);
      expect(claudeSignal.activeListeners()).toBe(0);
      expect(agySignal.activeListeners()).toBe(0);
      expect(unscopedSignal.activeListeners()).toBe(0);

      releaseEnsure();
      await receivePromise;
      connection.disconnect();
    }

    // Sub-case B: partial pending=true frame resolves newly ready claude and
    // antigravity waiters immediately (0 ms virtual time) while keeping pi and
    // unscoped waiters governed by the exact 80 ms barrier timer even when ensure stalls.
    {
      const gateway = createTestRunnerGateway({
        heartbeatIntervalMs: 1_000,
        initialRuntimeDiagnosticsSyncTimeoutMs: 80,
      });
      placeAgent(
        gateway,
        placement({ agentId: "agent-agy", runtime: { type: "antigravity" } }),
      );
      placeAgent(
        gateway,
        placement({ agentId: "agent-claude", runtime: { type: "claude" } }),
      );
      const peer = new RecordingPeer();
      const connection = await gateway.acceptConnection(
        principal(),
        {
          ...hello(),
          daemon_version: "dev",
          runtimes: ["codex"],
          runtime_diagnostics: runtimeDiagnostics({ ready: ["codex"] }),
        },
        peer,
      );

      const claudeSignal = trackAbortSignal();
      const agySignal = trackAbortSignal();
      const piSignal = trackAbortSignal();
      const unscopedSignal = trackAbortSignal();
      const claudeWaiter = gateway.awaitInitialRuntimeDiagnostics(
        "computer-local",
        claudeSignal.controller.signal,
        "claude",
      );
      const agyWaiter = gateway.awaitInitialRuntimeDiagnostics(
        "computer-local",
        agySignal.controller.signal,
        "antigravity",
      );
      let piSettled = false;
      const piWaiter = gateway
        .awaitInitialRuntimeDiagnostics(
          "computer-local",
          piSignal.controller.signal,
          "pi",
        )
        .finally(() => {
          piSettled = true;
        });
      let unscopedSettled = false;
      const unscopedWaiter = gateway
        .awaitInitialRuntimeDiagnostics(
          "computer-local",
          unscopedSignal.controller.signal,
        )
        .finally(() => {
          unscopedSettled = true;
        });

      let markEnsureBlocked!: () => void;
      const ensureBlocked = new Promise<void>((resolve) => {
        markEnsureBlocked = resolve;
      });
      let releaseEnsure!: () => void;
      const ensureGate = new Promise<void>((resolve) => {
        releaseEnsure = resolve;
      });
      const origSend = peer.send.bind(peer);
      vi.spyOn(peer, "send").mockImplementation(async (envelope) => {
        if (envelope.type === "agent_runner.ensure") {
          markEnsureBlocked();
          await ensureGate;
        }
        return origSend(envelope);
      });

      const receivePromise = connection.receive({
        type: "runner.runtime_diagnostics",
        protocol_version: "2",
        runner_id: "computer-local",
        sent_at: "2026-07-30T00:00:01.000Z",
        revision: 1,
        runtime_diagnostics: runtimeDiagnostics({
          ready: ["codex", "antigravity", "claude"],
        }),
        runtime_diagnostics_pending: true,
      });
      await ensureBlocked;

      // Newly ready runtimes settle immediately with 0 ms virtual time advanced.
      await Promise.all([claudeWaiter, agyWaiter]);
      expect(claudeSignal.activeListeners()).toBe(0);
      expect(agySignal.activeListeners()).toBe(0);
      expect(piSettled).toBe(false);
      expect(unscopedSettled).toBe(false);

      // The 80 ms barrier timer must remain armed until exact deadline and
      // resolve remaining pi and unscoped waiters cleanly while ensure is still blocked.
      await vi.advanceTimersByTimeAsync(79);
      await flushEventLoopTurns();
      expect(piSettled).toBe(false);
      expect(unscopedSettled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await Promise.all([piWaiter, unscopedWaiter]);
      expect(piSignal.activeListeners()).toBe(0);
      expect(unscopedSignal.activeListeners()).toBe(0);

      releaseEnsure();
      await receivePromise;
      connection.disconnect();
    }
  });

  it.each([
    ["retain", "partial"],
    ["retain", "complete"],
    ["revoke", "partial"],
    ["revoke", "complete"],
  ] as const)(
    "prevents cross-computer migration continuations from polluting a reconnecting target computer during welcome (%s target placement, %s diagnostics)",
    async (targetMode, diagnosticsMode) => {
      const gateway = createTestRunnerGateway({
        heartbeatIntervalMs: 1_000,
        initialRuntimeDiagnosticsSyncTimeoutMs: 10_000,
      });
      const sourcePrincipal = {
        runnerId: "computer-source",
        credentialGeneration: 0,
        tenantOwners: [
          { tenantId: "tenant-acme", ownerActorId: "actor-alice" },
        ],
      };
      const targetPrincipal = {
        runnerId: "computer-target",
        credentialGeneration: 0,
        tenantOwners: [
          { tenantId: "tenant-acme", ownerActorId: "actor-alice" },
        ],
      };
      const registry = testRegistryOf(gateway);
      registry.enroll({
        computerId: "computer-source",
        tenantId: "tenant-acme",
        ownerActorId: "actor-alice",
      });
      registry.enroll({
        computerId: "computer-target",
        tenantId: "tenant-acme",
        ownerActorId: "actor-alice",
      });
      placeAgent(gateway, {
        ...placement({
          agentId: "agent-migrating",
          runtime: { type: "codex" },
        }),
        computerId: "computer-source",
      });

      const peerSource = new RecordingPeer();
      const connSource = await gateway.acceptConnection(
        sourcePrincipal,
        {
          ...hello(),
          runner_id: "computer-source",
          daemon_version: "dev",
          runtimes: ["codex"],
          runtime_diagnostics: runtimeDiagnostics({ ready: ["codex"] }),
        },
        peerSource,
      );
      const sourceEnsure = requireCommand(peerSource, "agent_runner.ensure");
      expect(sourceEnsure.agent_id).toBe("agent-migrating");
      await acknowledgeReady(connSource, sourceEnsure);

      const peerTarget1 = new RecordingPeer();
      const connTarget1 = await gateway.acceptConnection(
        targetPrincipal,
        {
          ...hello(),
          runner_id: "computer-target",
          daemon_version: "dev",
          runtimes: ["codex"],
          runtime_diagnostics: runtimeDiagnostics({ ready: ["codex"] }),
        },
        peerTarget1,
      );
      if (diagnosticsMode === "complete") {
        await connTarget1.receive({
          type: "runner.runtime_diagnostics",
          protocol_version: "2",
          runner_id: "computer-target",
          sent_at: "2026-07-30T00:00:01.000Z",
          revision: 1,
          runtime_diagnostics: runtimeDiagnostics({
            ready: ["codex", "antigravity"],
          }),
          runtime_diagnostics_pending: false,
        });
      } else {
        await connTarget1.receive({
          type: "runner.runtime_diagnostics",
          protocol_version: "2",
          runner_id: "computer-target",
          sent_at: "2026-07-30T00:00:01.000Z",
          revision: 1,
          runtime_diagnostics: runtimeDiagnostics({ ready: ["codex"] }),
          runtime_diagnostics_pending: true,
        });
      }

      let markRemovePaused!: () => void;
      const removePaused = new Promise<void>((resolve) => {
        markRemovePaused = resolve;
      });
      let releaseRemove!: () => void;
      const removeGate = new Promise<void>((resolve) => {
        releaseRemove = resolve;
      });
      const origSourceSend = peerSource.send.bind(peerSource);
      vi.spyOn(peerSource, "send").mockImplementation(async (envelope) => {
        if (envelope.type === "agent_runner.remove") {
          markRemovePaused();
          await removeGate;
        }
        return origSourceSend(envelope);
      });

      const migration = gateway.ensureReadyLocalAgentRunner(
        localRequirement("agent-migrating", {
          computerId: "computer-target",
          runtimeType: "codex",
          assignmentRevision: 2,
        }),
      );
      await removePaused;

      if (targetMode === "retain") {
        placeAgent(gateway, {
          ...placement({
            agentId: "agent-migrating",
            runtime: { type: "codex" },
            assignmentRevision: 2,
          }),
          computerId: "computer-target",
        });
      } else {
        registry.unplace("agent-migrating");
      }

      // Target computer disconnects and reconnects as epoch 3 while source
      // removal is still in flight, pausing mid-welcome.
      connTarget1.disconnect();
      let markWelcomePaused!: () => void;
      const welcomePaused = new Promise<void>((resolve) => {
        markWelcomePaused = resolve;
      });
      let releaseWelcome!: () => void;
      const welcomeGate = new Promise<void>((resolve) => {
        releaseWelcome = resolve;
      });
      const peerTarget2 = new RecordingPeer();
      const origTarget2Send = peerTarget2.send.bind(peerTarget2);
      vi.spyOn(peerTarget2, "send").mockImplementation(async (envelope) => {
        await origTarget2Send(envelope);
        if (envelope.type === "runner.welcome") {
          markWelcomePaused();
          await welcomeGate;
        }
      });

      const acceptingTarget2 = gateway.acceptConnection(
        targetPrincipal,
        {
          ...hello(),
          runner_id: "computer-target",
          daemon_version: diagnosticsMode === "partial" ? "dev" : "0.87.0",
          runtimes:
            diagnosticsMode === "partial"
              ? ["codex"]
              : ["codex", "antigravity"],
          runtime_diagnostics: runtimeDiagnostics({
            ready:
              diagnosticsMode === "partial"
                ? ["codex"]
                : ["codex", "antigravity"],
          }),
        },
        peerTarget2,
      );
      await welcomePaused;

      // Resume source computer's remove while target epoch 3 is still mid-welcome.
      releaseRemove();
      await expect(migration).rejects.toThrow(LocalAgentRunnerReadinessError);
      await flushEventLoopTurns();

      // Target epoch 3 must NEVER receive premature agent_runner.ensure before
      // its own welcome handshake finishes.
      expect(peerTarget2.allSent.map((frame) => frame.type)).toEqual([
        "runner.welcome",
      ]);

      // Completing target epoch 3's welcome must succeed cleanly without
      // throwing "Agent Runner desired-state reconciliation is already active".
      releaseWelcome();
      const connTarget2 = await acceptingTarget2;
      if (targetMode === "retain") {
        expect(peerTarget2.allSent.map((frame) => frame.type)).toEqual([
          "runner.welcome",
          "runtime.registration.snapshot",
          "agent_runner.ensure",
        ]);
        const targetEnsures = commands(peerTarget2, "agent_runner.ensure");
        expect(targetEnsures.map((cmd) => cmd.agent_id)).toEqual([
          "agent-migrating",
        ]);
        await acknowledgeReady(connTarget2, targetEnsures[0]!);
      } else {
        expect(peerTarget2.allSent.map((frame) => frame.type)).toEqual([
          "runner.welcome",
          "runtime.registration.snapshot",
          "runner.reconciled",
        ]);
        expect(commands(peerTarget2, "agent_runner.ensure")).toHaveLength(0);
      }
      connTarget2.disconnect();
      connSource.disconnect();
    },
  );

  it.each([
    ["delete", "dev"],
    ["delete", "0.87.0"],
    ["noteAgentPlacement", "dev"],
    ["noteAgentPlacement", "0.87.0"],
    ["migrate", "dev"],
    ["migrate", "0.87.0"],
  ] as const)(
    "delivers agent_runner.remove on an active post-welcome connection while initial ensure write is in-flight (%s, daemon %s)",
    async (action, daemonVersion) => {
      const gateway = createTestRunnerGateway({
        heartbeatIntervalMs: 1_000,
        initialRuntimeDiagnosticsSyncTimeoutMs: 10_000,
      });
      const sourcePrincipal = {
        runnerId: "computer-source",
        credentialGeneration: 0,
        tenantOwners: [
          { tenantId: "tenant-acme", ownerActorId: "actor-alice" },
        ],
      };
      const targetPrincipal = {
        runnerId: "computer-target",
        credentialGeneration: 0,
        tenantOwners: [
          { tenantId: "tenant-acme", ownerActorId: "actor-alice" },
        ],
      };
      const registry = testRegistryOf(gateway);
      registry.enroll({
        computerId: "computer-source",
        tenantId: "tenant-acme",
        ownerActorId: "actor-alice",
      });
      registry.enroll({
        computerId: "computer-target",
        tenantId: "tenant-acme",
        ownerActorId: "actor-alice",
      });
      placeAgent(gateway, {
        ...placement({ agentId: "agent-b", runtime: { type: "codex" } }),
        computerId: "computer-source",
      });

      let connTarget: RunnerGatewayConnection | undefined;
      let peerTarget: RecordingPeer | undefined;
      if (action === "migrate") {
        peerTarget = new RecordingPeer();
        connTarget = await gateway.acceptConnection(
          targetPrincipal,
          {
            ...hello(),
            runner_id: "computer-target",
            daemon_version: daemonVersion,
            runtimes: ["codex"],
            runtime_diagnostics: runtimeDiagnostics({ ready: ["codex"] }),
          },
          peerTarget,
        );
      }

      let markEnsureBlocked!: () => void;
      const ensureBlocked = new Promise<void>((resolve) => {
        markEnsureBlocked = resolve;
      });
      let releaseEnsure!: () => void;
      const ensureGate = new Promise<void>((resolve) => {
        releaseEnsure = resolve;
      });
      const peerSource = new RecordingPeer();
      const origSourceSend = peerSource.send.bind(peerSource);
      vi.spyOn(peerSource, "send").mockImplementation(async (envelope) => {
        if (envelope.type === "agent_runner.ensure") {
          markEnsureBlocked();
          await ensureGate;
        }
        return origSourceSend(envelope);
      });

      const acceptingSource = gateway.acceptConnection(
        sourcePrincipal,
        {
          ...hello(),
          runner_id: "computer-source",
          daemon_version: daemonVersion,
          runtimes: ["codex"],
          runtime_diagnostics: runtimeDiagnostics({ ready: ["codex"] }),
        },
        peerSource,
      );
      await ensureBlocked;

      // Trigger delete, noteAgentPlacement, or migration to target computer
      // while source computer's initial ensure write callback is still blocked.
      if (action === "delete") {
        registry.unplace("agent-b");
        await gateway.finalizeDeletedLocalAgentRunner("agent-b");
      } else if (action === "noteAgentPlacement") {
        registry.unplace("agent-b");
        await gateway.noteAgentPlacement("agent-b", "computer-target");
      } else {
        placeAgent(gateway, {
          ...placement({
            agentId: "agent-b",
            runtime: { type: "codex" },
            assignmentRevision: 2,
          }),
          computerId: "computer-target",
        });
        const migratePromise = gateway.ensureReadyLocalAgentRunner(
          localRequirement("agent-b", {
            computerId: "computer-target",
            runtimeType: "codex",
            assignmentRevision: 2,
          }),
        );
        const targetEnsure = await vi.waitFor(() =>
          requireCommand(peerTarget!, "agent_runner.ensure"),
        );
        expect(targetEnsure.agent_id).toBe("agent-b");
        await acknowledgeReady(connTarget!, targetEnsure);
        await expect(migratePromise).resolves.toBe(1);
      }

      // Unblock source computer's initial ensure write and confirm handshake completes
      // cleanly without throwing "Agent Runner desired-state reconciliation is already active".
      releaseEnsure();
      const connSource = await acceptingSource;
      const sourceEnsure = requireCommand(peerSource, "agent_runner.ensure");
      expect(sourceEnsure).toMatchObject({
        agent_id: "agent-b",
        runner_revision: 1,
      });

      // Once source computer acknowledges rev 1, reconciliation must immediately
      // dispatch agent_runner.remove (rev 2) so old rev 1 is never left ready.
      await acknowledgeReady(connSource, sourceEnsure);
      const sourceRemove = await vi.waitFor(() =>
        requireCommand(peerSource, "agent_runner.remove"),
      );
      expect(sourceRemove).toMatchObject({
        agent_id: "agent-b",
        runner_revision: 2,
      });
      await connSource.receive(
        runnerOutcome(sourceRemove, {
          type: "agent_runner.state",
          state: "removed",
        }),
      );

      // Two subsequent full diagnostics frames on source computer must NOT
      // leave or resurrect rev 1 as ready.
      await connSource.receive({
        type: "runner.runtime_diagnostics",
        protocol_version: "2",
        runner_id: "computer-source",
        sent_at: "2026-07-30T00:00:01.000Z",
        revision: 1,
        runtime_diagnostics: runtimeDiagnostics({
          ready: ["codex", "antigravity"],
        }),
        ...(daemonVersion === "dev"
          ? { runtime_diagnostics_pending: true }
          : {}),
      });
      await connSource.receive({
        type: "runner.runtime_diagnostics",
        protocol_version: "2",
        runner_id: "computer-source",
        sent_at: "2026-07-30T00:00:02.000Z",
        revision: 2,
        runtime_diagnostics: runtimeDiagnostics({
          ready: ["codex", "antigravity"],
        }),
        ...(daemonVersion === "dev"
          ? { runtime_diagnostics_pending: false }
          : {}),
      });

      expect(commands(peerSource, "agent_runner.ensure")).toHaveLength(1);
      expect(commands(peerSource, "agent_runner.remove")).toHaveLength(1);
      await expect(
        gateway.startOperation({
          ...operationTarget({
            agentId: "agent-b",
            runtime: { type: "codex" },
          }),
          runnerId: "computer-source",
        }),
      ).rejects.toThrow("Agent Runner desired state is not ready");

      if (action === "migrate") {
        // Target computer alone serves operations (zero dual-ready split-brain).
        await expect(
          gateway.startOperation({
            ...operationTarget({
              agentId: "agent-b",
              runtime: { type: "codex" },
            }),
            runnerId: "computer-target",
          }),
        ).resolves.toMatchObject({ operationId: expect.any(String) });
      }

      connSource.disconnect();
      connTarget?.disconnect();
    },
  );

  it.each([
    ["delete", "welcome", "dev"],
    ["delete", "welcome", "0.87.0"],
    ["delete", "registration.snapshot", "dev"],
    ["delete", "registration.snapshot", "0.87.0"],
    ["noteAgentPlacement", "welcome", "dev"],
    ["noteAgentPlacement", "welcome", "0.87.0"],
    ["noteAgentPlacement", "registration.snapshot", "dev"],
    ["noteAgentPlacement", "registration.snapshot", "0.87.0"],
    ["migrate", "welcome", "dev"],
    ["migrate", "welcome", "0.87.0"],
    ["migrate", "registration.snapshot", "dev"],
    ["migrate", "registration.snapshot", "0.87.0"],
  ] as const)(
    "prevents stale connect snapshots from resurrecting removed or migrated runners during %s while paused at %s (daemon %s)",
    async (action, pauseStage, daemonVersion) => {
      const gateway = createTestRunnerGateway({
        heartbeatIntervalMs: 1_000,
        initialRuntimeDiagnosticsSyncTimeoutMs: 10_000,
      });
      const sourcePrincipal = {
        runnerId: "computer-source",
        credentialGeneration: 0,
        tenantOwners: [
          { tenantId: "tenant-acme", ownerActorId: "actor-alice" },
        ],
      };
      const targetPrincipal = {
        runnerId: "computer-target",
        credentialGeneration: 0,
        tenantOwners: [
          { tenantId: "tenant-acme", ownerActorId: "actor-alice" },
        ],
      };
      const registry = testRegistryOf(gateway);
      registry.enroll({
        computerId: "computer-source",
        tenantId: "tenant-acme",
        ownerActorId: "actor-alice",
      });
      registry.enroll({
        computerId: "computer-target",
        tenantId: "tenant-acme",
        ownerActorId: "actor-alice",
      });
      const sourcePlacement = {
        ...placement({ agentId: "agent-b", runtime: { type: "codex" } }),
        computerId: "computer-source",
      };
      placeAgent(gateway, sourcePlacement);

      // Epoch 1 on source holds agent-b ready at runner_revision=1.
      const peerSource1 = new RecordingPeer();
      const connSource1 = await gateway.acceptConnection(
        sourcePrincipal,
        {
          ...hello(),
          runner_id: "computer-source",
          daemon_version: daemonVersion,
          runtimes: ["codex"],
          runtime_diagnostics: runtimeDiagnostics({ ready: ["codex"] }),
        },
        peerSource1,
      );
      const sourceEnsure1 = requireCommand(peerSource1, "agent_runner.ensure");
      expect(sourceEnsure1).toMatchObject({
        agent_id: "agent-b",
        runner_revision: 1,
      });
      await acknowledgeReady(connSource1, sourceEnsure1);

      let connTarget: RunnerGatewayConnection | undefined;
      let peerTarget: RecordingPeer | undefined;
      if (action === "migrate") {
        peerTarget = new RecordingPeer();
        connTarget = await gateway.acceptConnection(
          targetPrincipal,
          {
            ...hello(),
            runner_id: "computer-target",
            daemon_version: daemonVersion,
            runtimes: ["codex"],
            runtime_diagnostics: runtimeDiagnostics({ ready: ["codex"] }),
          },
          peerTarget,
        );
      }

      // Source reconnects as epoch 2 carrying stale rev 1 in hello.agent_runners
      // and pauses while sending welcome or runtime.registration.snapshot (AFTER
      // computerRegistry.connect() has already returned the pre-mutation placement).
      let markPaused!: () => void;
      const paused = new Promise<void>((resolve) => {
        markPaused = resolve;
      });
      let releasePause!: () => void;
      const pauseGate = new Promise<void>((resolve) => {
        releasePause = resolve;
      });
      const targetFrameType =
        pauseStage === "welcome"
          ? "runner.welcome"
          : "runtime.registration.snapshot";
      const peerSource2 = new RecordingPeer();
      const origSource2Send = peerSource2.send.bind(peerSource2);
      vi.spyOn(peerSource2, "send").mockImplementation(async (envelope) => {
        if (envelope.type === targetFrameType) {
          markPaused();
          await pauseGate;
        }
        return origSource2Send(envelope);
      });

      const acceptingSource2 = gateway.acceptConnection(
        sourcePrincipal,
        {
          ...hello(),
          runner_id: "computer-source",
          daemon_version: daemonVersion,
          runtimes: ["codex"],
          runtime_diagnostics: runtimeDiagnostics({ ready: ["codex"] }),
          agent_runners: [
            {
              runner_id: "computer-source",
              tenant_id: "tenant-acme",
              agent_id: "agent-b",
              registration_id: sourceEnsure1.registration_id,
              assignment_revision: sourceEnsure1.assignment_revision,
              runner_revision: 1,
              workspace_grant_id: sourceEnsure1.workspace_grant_id,
              runtime: sourceEnsure1.runtime,
              state: "ready",
              runner_pid: 4201,
            },
          ],
        },
        peerSource2,
      );
      await paused;

      // Concurrently trigger delete, noteAgentPlacement, or migrate while epoch 2
      // is paused in welcome / registration.snapshot before start() begins.
      if (action === "delete") {
        registry.unplace("agent-b");
        await gateway.finalizeDeletedLocalAgentRunner("agent-b");
      } else if (action === "noteAgentPlacement") {
        registry.unplace("agent-b");
        await gateway.noteAgentPlacement("agent-b", "computer-target");
      } else {
        placeAgent(gateway, {
          ...placement({
            agentId: "agent-b",
            runtime: { type: "codex" },
            assignmentRevision: 2,
          }),
          computerId: "computer-target",
        });
        const migratePromise = gateway.ensureReadyLocalAgentRunner(
          localRequirement("agent-b", {
            computerId: "computer-target",
            runtimeType: "codex",
            assignmentRevision: 2,
          }),
        );
        const targetEnsure = await vi.waitFor(() =>
          requireCommand(peerTarget!, "agent_runner.ensure"),
        );
        expect(targetEnsure.agent_id).toBe("agent-b");
        await acknowledgeReady(connTarget!, targetEnsure);
        await expect(migratePromise).resolves.toBe(1);
      }

      // No premature ensure/remove commands may be emitted before welcome/snapshot settles.
      expect(commands(peerSource2, "agent_runner.ensure")).toHaveLength(0);
      expect(commands(peerSource2, "agent_runner.remove")).toHaveLength(0);

      releasePause();
      const connSource2 = await acceptingSource2;

      // Epoch 2 must filter out the revoked placement and reconcile the stale
      // rev 1 snapshot into agent_runner.remove (rev 2) after welcome & snapshot.
      expect(
        peerSource2.allSent.slice(0, 3).map((frame) => frame.type),
      ).toEqual([
        "runner.welcome",
        "runtime.registration.snapshot",
        "agent_runner.remove",
      ]);
      expect(commands(peerSource2, "agent_runner.ensure")).toHaveLength(0);
      const sourceRemove = requireCommand(peerSource2, "agent_runner.remove");
      expect(sourceRemove).toMatchObject({
        agent_id: "agent-b",
        runner_revision: 2,
      });
      await connSource2.receive(
        runnerOutcome(sourceRemove, {
          type: "agent_runner.state",
          state: "removed",
        }),
      );

      // Subsequent diagnostics frames must never resurrect the removed placement.
      await connSource2.receive({
        type: "runner.runtime_diagnostics",
        protocol_version: "2",
        runner_id: "computer-source",
        sent_at: "2026-07-30T00:00:01.000Z",
        revision: 1,
        runtime_diagnostics: runtimeDiagnostics({
          ready: ["codex", "antigravity"],
        }),
        ...(daemonVersion === "dev"
          ? { runtime_diagnostics_pending: false }
          : {}),
      });

      // Zero operation.start dispatched to source computer B.
      await expect(
        gateway.startOperation({
          ...operationTarget({
            agentId: "agent-b",
            runtime: { type: "codex" },
          }),
          runnerId: "computer-source",
        }),
      ).rejects.toThrow("Agent Runner desired state is not ready");
      expect(
        peerSource2.sent.filter((frame) => frame.type === "operation.start"),
      ).toHaveLength(0);

      if (action === "migrate") {
        // Target computer A alone serves operations (zero A/B dual-active split-brain).
        await expect(
          gateway.startOperation({
            ...operationTarget({
              agentId: "agent-b",
              runtime: { type: "codex" },
            }),
            runnerId: "computer-target",
          }),
        ).resolves.toMatchObject({ operationId: expect.any(String) });
        expect(
          peerTarget!.sent.filter((frame) => frame.type === "operation.start"),
        ).toHaveLength(1);
      }

      connSource2.disconnect();
      connTarget?.disconnect();
    },
  );

  it.each(["slow-close", "no-close-callback"] as const)(
    "immediately wakes replaced DSH handshake waiters without blocking same-agent follow-up requests (%s)",
    async (closeMode) => {
      const gateway = createTestRunnerGateway({
        heartbeatIntervalMs: 1_000,
        agentRunnerReadyTimeoutMs: 10_000,
        postWelcomeDshSyncTimeoutMs: 10_000,
      });
      const dshModel = "deepseek-official/deepseek-chat";
      placeAgent(
        gateway,
        placement({
          agentId: "agent-dsh-replace",
          runtime: { type: "dsh", model: dshModel },
        }),
      );
      const fullDiagnostics = [
        ...runtimeDiagnostics({ ready: ["codex"] }),
        {
          type: "dsh" as const,
          status: "ready" as const,
          protocol: "acp" as const,
          version: "0.3.0-rc.4",
          checked_at: "2026-07-30T00:00:00.000Z",
          models: [
            {
              id: dshModel,
              label: "DeepSeek Chat",
              is_default: true,
              allowed_reasoning_effort: [],
            },
          ],
        },
      ] as RunnerHello["runtime_diagnostics"];

      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      let slowCloseTimer: ReturnType<typeof setTimeout> | undefined;
      let slowCloseFired = false;
      let conn1: RunnerGatewayConnection | undefined;
      let conn2: RunnerGatewayConnection | undefined;
      try {
        const peer1 = new RecordingPeer();
        const origClose1 = peer1.close.bind(peer1);
        vi.spyOn(peer1, "close").mockImplementation((code, reason) => {
          origClose1(code, reason);
          if (closeMode === "slow-close") {
            slowCloseTimer = setTimeout(() => {
              slowCloseFired = true;
              conn1?.disconnect();
            }, 1_000);
            slowCloseTimer.unref?.();
          }
          // In "no-close-callback" mode, never invoke conn1.disconnect().
        });

        // Epoch 1 omits DSH from runner.hello so post-welcome DSH sync keeps
        // agentRunnerHandshake open on the replaced connection.
        conn1 = await gateway.acceptConnection(
          principal(),
          {
            ...hello(),
            daemon_version: "0.87.0",
            runtimes: ["codex"],
            runtime_diagnostics: runtimeDiagnostics({ ready: ["codex"] }),
          },
          peer1,
        );

        const req1 = gateway.ensureReadyLocalAgentRunner(
          localRequirement("agent-dsh-replace", {
            runtimeType: "dsh",
            modelId: dshModel,
          }),
        );
        let req1Settled = false;
        const req1Result = req1.then(
          (rev) => {
            req1Settled = true;
            return { ok: true as const, rev };
          },
          (error: unknown) => {
            req1Settled = true;
            return { ok: false as const, error };
          },
        );
        await flushEventLoopTurns();
        expect(req1Settled).toBe(false);

        // Replace epoch 1 with epoch 2 (DSH already ready in hello). Epoch 1's
        // handshake waiter must wake immediately (0 ms virtual time) on replacement
        // instead of waiting for 1s slow WS close or 10s agentRunnerReadyTimeoutMs.
        const peer2 = new RecordingPeer();
        conn2 = await gateway.acceptConnection(
          principal(),
          {
            ...hello(),
            daemon_version: "0.87.0",
            runtimes: ["codex", "dsh"],
            runtime_diagnostics: fullDiagnostics,
          },
          peer2,
        );
        const ensure2 = requireCommand(peer2, "agent_runner.ensure");
        await acknowledgeReady(conn2, ensure2);

        const req2 = gateway.ensureReadyLocalAgentRunner(
          localRequirement("agent-dsh-replace", {
            runtimeType: "dsh",
            modelId: dshModel,
          }),
        );

        await expect(req1Result).resolves.toMatchObject({
          ok: false,
          error: expect.objectContaining({
            message: expect.stringMatching(/disconnected/i),
          }),
        });
        await expect(req2).resolves.toBe(ensure2.runner_revision);
        expect(slowCloseFired).toBe(false);
        if (closeMode === "slow-close") {
          expect(vi.getTimerCount()).toBeGreaterThan(0);
          await vi.advanceTimersByTimeAsync(1_000);
          expect(slowCloseFired).toBe(true);
        } else {
          await vi.advanceTimersByTimeAsync(1_000);
          expect(slowCloseFired).toBe(false);
        }
        expect(peer1.closed).toHaveLength(1);
        expect(peer1.closed[0]?.code).toBe(1012);
      } finally {
        if (slowCloseTimer) clearTimeout(slowCloseTimer);
        conn2?.disconnect();
      }
    },
  );

  it.each([
    ["noteAgentPlacement", "welcome", "dev", "before-remove-ack"],
    ["noteAgentPlacement", "welcome", "dev", "after-remove-ack"],
    ["noteAgentPlacement", "welcome", "0.87.0", "before-remove-ack"],
    ["noteAgentPlacement", "welcome", "0.87.0", "after-remove-ack"],
    ["noteAgentPlacement", "registration.snapshot", "dev", "before-remove-ack"],
    ["noteAgentPlacement", "registration.snapshot", "dev", "after-remove-ack"],
    [
      "noteAgentPlacement",
      "registration.snapshot",
      "0.87.0",
      "before-remove-ack",
    ],
    [
      "noteAgentPlacement",
      "registration.snapshot",
      "0.87.0",
      "after-remove-ack",
    ],
    ["migrate", "welcome", "dev", "before-remove-ack"],
    ["migrate", "welcome", "dev", "after-remove-ack"],
    ["migrate", "welcome", "0.87.0", "before-remove-ack"],
    ["migrate", "welcome", "0.87.0", "after-remove-ack"],
    ["migrate", "registration.snapshot", "dev", "before-remove-ack"],
    ["migrate", "registration.snapshot", "dev", "after-remove-ack"],
    ["migrate", "registration.snapshot", "0.87.0", "before-remove-ack"],
    ["migrate", "registration.snapshot", "0.87.0", "after-remove-ack"],
  ] as const)(
    "never resurrects stale assignment_revision=1 during ABA B1->A2->B3 (%s, paused at %s, daemon %s, ensure %s)",
    async (leaveAction, pauseStage, daemonVersion, ensureTiming) => {
      const gateway = createTestRunnerGateway({
        heartbeatIntervalMs: 1_000,
        initialRuntimeDiagnosticsSyncTimeoutMs: 10_000,
      });
      const sourcePrincipal = {
        runnerId: "computer-source",
        credentialGeneration: 0,
        tenantOwners: [
          { tenantId: "tenant-acme", ownerActorId: "actor-alice" },
        ],
      };
      const targetPrincipal = {
        runnerId: "computer-target",
        credentialGeneration: 0,
        tenantOwners: [
          { tenantId: "tenant-acme", ownerActorId: "actor-alice" },
        ],
      };
      const registry = testRegistryOf(gateway);
      registry.enroll({
        computerId: "computer-source",
        tenantId: "tenant-acme",
        ownerActorId: "actor-alice",
      });
      registry.enroll({
        computerId: "computer-target",
        tenantId: "tenant-acme",
        ownerActorId: "actor-alice",
      });
      placeAgent(gateway, {
        ...placement({
          agentId: "agent-b",
          runtime: { type: "codex" },
          assignmentRevision: 1,
        }),
        computerId: "computer-source",
      });

      const peerSource1 = new RecordingPeer();
      const connSource1 = await gateway.acceptConnection(
        sourcePrincipal,
        {
          ...hello(),
          runner_id: "computer-source",
          daemon_version: daemonVersion,
          runtimes: ["codex"],
          runtime_diagnostics: runtimeDiagnostics({ ready: ["codex"] }),
        },
        peerSource1,
      );
      const sourceEnsure1 = requireCommand(peerSource1, "agent_runner.ensure");
      expect(sourceEnsure1).toMatchObject({
        agent_id: "agent-b",
        assignment_revision: 1,
        runner_revision: 1,
      });
      await acknowledgeReady(connSource1, sourceEnsure1);

      let connTarget: RunnerGatewayConnection | undefined;
      let peerTarget: RecordingPeer | undefined;
      if (leaveAction === "migrate") {
        peerTarget = new RecordingPeer();
        connTarget = await gateway.acceptConnection(
          targetPrincipal,
          {
            ...hello(),
            runner_id: "computer-target",
            daemon_version: daemonVersion,
            runtimes: ["codex"],
            runtime_diagnostics: runtimeDiagnostics({ ready: ["codex"] }),
          },
          peerTarget,
        );
      }

      // Source reconnects as epoch 2 with B1 (assignment_revision=1) captured
      // from registry before ABA mutations, paused at welcome or registration.snapshot.
      let markPaused!: () => void;
      const paused = new Promise<void>((resolve) => {
        markPaused = resolve;
      });
      let releasePause!: () => void;
      const pauseGate = new Promise<void>((resolve) => {
        releasePause = resolve;
      });
      const targetFrameType =
        pauseStage === "welcome"
          ? "runner.welcome"
          : "runtime.registration.snapshot";
      const peerSource2 = new RecordingPeer();
      const origSource2Send = peerSource2.send.bind(peerSource2);
      vi.spyOn(peerSource2, "send").mockImplementation(async (envelope) => {
        if (envelope.type === targetFrameType) {
          markPaused();
          await pauseGate;
        }
        return origSource2Send(envelope);
      });

      const acceptingSource2 = gateway.acceptConnection(
        sourcePrincipal,
        {
          ...hello(),
          runner_id: "computer-source",
          daemon_version: daemonVersion,
          runtimes: ["codex"],
          runtime_diagnostics: runtimeDiagnostics({ ready: ["codex"] }),
          agent_runners: [
            {
              runner_id: "computer-source",
              tenant_id: "tenant-acme",
              agent_id: "agent-b",
              registration_id: sourceEnsure1.registration_id,
              assignment_revision: 1,
              runner_revision: 1,
              workspace_grant_id: sourceEnsure1.workspace_grant_id,
              runtime: sourceEnsure1.runtime,
              state: "ready",
              runner_pid: 4301,
            },
          ],
        },
        peerSource2,
      );
      await paused;

      // Step A2: move agent-b away from source to target (revokes B1's connect token).
      if (leaveAction === "noteAgentPlacement") {
        placeAgent(gateway, {
          ...placement({
            agentId: "agent-b",
            runtime: { type: "codex" },
            assignmentRevision: 2,
          }),
          computerId: "computer-target",
        });
        await gateway.noteAgentPlacement("agent-b", "computer-target");
      } else {
        placeAgent(gateway, {
          ...placement({
            agentId: "agent-b",
            runtime: { type: "codex" },
            assignmentRevision: 2,
          }),
          computerId: "computer-target",
        });
        const migratePromise = gateway.ensureReadyLocalAgentRunner(
          localRequirement("agent-b", {
            computerId: "computer-target",
            runtimeType: "codex",
            assignmentRevision: 2,
          }),
        );
        const targetEnsure = await vi.waitFor(() =>
          requireCommand(peerTarget!, "agent_runner.ensure"),
        );
        expect(targetEnsure).toMatchObject({
          agent_id: "agent-b",
          assignment_revision: 2,
        });
        await acknowledgeReady(connTarget!, targetEnsure);
        await expect(migratePromise).resolves.toBe(1);
      }

      // Step B3: move agent-b back to source with assignment_revision=3 while
      // epoch 2 is STILL paused with stale B1 (assignment_revision=1).
      placeAgent(gateway, {
        ...placement({
          agentId: "agent-b",
          runtime: { type: "codex" },
          assignmentRevision: 3,
        }),
        computerId: "computer-source",
      });
      await gateway.noteAgentPlacement("agent-b", "computer-source");
      if (leaveAction === "migrate") {
        const targetRemove = requireCommand(peerTarget!, "agent_runner.remove");
        await connTarget!.receive(
          runnerOutcome(targetRemove, {
            type: "agent_runner.state",
            state: "removed",
          }),
        );
      }

      // Resume epoch 2: revocation of stale B1 MUST stay irrevocable so rev=1
      // is never resurrected; stale hello rev=1 must be removed first (rev 2).
      releasePause();
      const connSource2 = await acceptingSource2;
      expect(
        peerSource2.allSent.slice(0, 3).map((frame) => frame.type),
      ).toEqual([
        "runner.welcome",
        "runtime.registration.snapshot",
        "agent_runner.remove",
      ]);
      expect(commands(peerSource2, "agent_runner.ensure")).toHaveLength(0);
      const sourceRemove = requireCommand(peerSource2, "agent_runner.remove");
      expect(sourceRemove).toMatchObject({
        agent_id: "agent-b",
        runner_revision: 2,
      });

      // Zero operation.start may be dispatched to B with stale assignment_revision=1.
      await expect(
        gateway.startOperation({
          ...operationTarget({
            agentId: "agent-b",
            runtime: { type: "codex" },
          }),
          runnerId: "computer-source",
        }),
      ).rejects.toThrow(/not yet reconciled|not ready/i);
      expect(
        peerSource2.sent.filter((frame) => frame.type === "operation.start"),
      ).toHaveLength(0);

      // Converge cleanly to authoritative B3 (assignment_revision=3) either
      // queued behind the in-flight remove (#reconcileAgain) or after remove ACK.
      let ensureB3Promise: Promise<number>;
      if (ensureTiming === "before-remove-ack") {
        ensureB3Promise = gateway.ensureReadyLocalAgentRunner(
          localRequirement("agent-b", {
            computerId: "computer-source",
            runtimeType: "codex",
            assignmentRevision: 3,
          }),
        );
        await connSource2.receive(
          runnerOutcome(sourceRemove, {
            type: "agent_runner.state",
            state: "removed",
          }),
        );
      } else {
        await connSource2.receive(
          runnerOutcome(sourceRemove, {
            type: "agent_runner.state",
            state: "removed",
          }),
        );
        await connSource2.receive({
          type: "runner.runtime_diagnostics",
          protocol_version: "2",
          runner_id: "computer-source",
          sent_at: "2026-07-30T00:00:01.000Z",
          revision: 1,
          runtime_diagnostics: runtimeDiagnostics({
            ready: ["codex", "antigravity"],
          }),
          ...(daemonVersion === "dev"
            ? { runtime_diagnostics_pending: false }
            : {}),
        });
        await expect(
          gateway.startOperation({
            ...operationTarget({
              agentId: "agent-b",
              runtime: { type: "codex" },
            }),
            runnerId: "computer-source",
          }),
        ).rejects.toThrow("Agent Runner desired state is not ready");
        ensureB3Promise = gateway.ensureReadyLocalAgentRunner(
          localRequirement("agent-b", {
            computerId: "computer-source",
            runtimeType: "codex",
            assignmentRevision: 3,
          }),
        );
      }

      const sourceEnsureB3 = await vi.waitFor(() =>
        requireCommand(peerSource2, "agent_runner.ensure"),
      );
      expect(sourceEnsureB3).toMatchObject({
        agent_id: "agent-b",
        assignment_revision: 3,
        runner_revision: 3,
      });
      await acknowledgeReady(connSource2, sourceEnsureB3);
      await expect(ensureB3Promise).resolves.toBe(3);

      // Authoritative B3 serves operations; stale assignment_revision=1 never ran.
      await expect(
        gateway.startOperation({
          ...operationTarget({
            agentId: "agent-b",
            runtime: { type: "codex" },
          }),
          runnerId: "computer-source",
        }),
      ).resolves.toMatchObject({ operationId: expect.any(String) });
      const opStarts = peerSource2.sent.filter(
        (
          frame,
        ): frame is Extract<
          AgentToDaemonEnvelope,
          { type: "operation.start" }
        > => frame.type === "operation.start",
      );
      expect(opStarts).toHaveLength(1);
      expect(opStarts[0]).toMatchObject({
        agent_id: "agent-b",
        assignment_revision: 3,
        runner_revision: 3,
      });
      expect(
        commands(peerSource2, "agent_runner.ensure").some(
          (cmd) => cmd.assignment_revision === 1,
        ),
      ).toBe(false);

      connSource2.disconnect();
      connTarget?.disconnect();
    },
  );

  it.each([
    ["noteAgentPlacement", "welcome", "dev"],
    ["noteAgentPlacement", "welcome", "0.87.0"],
    ["noteAgentPlacement", "registration.snapshot", "dev"],
    ["noteAgentPlacement", "registration.snapshot", "0.87.0"],
    ["migrate", "welcome", "dev"],
    ["migrate", "welcome", "0.87.0"],
    ["migrate", "registration.snapshot", "dev"],
    ["migrate", "registration.snapshot", "0.87.0"],
  ] as const)(
    "prevents an older blocked %s removal on epoch 1 from retroactively poisoning a newer B3 connect token paused at %s (daemon %s)",
    async (oldAction, pauseStage, daemonVersion) => {
      const gateway = createTestRunnerGateway({
        heartbeatIntervalMs: 1_000,
        initialRuntimeDiagnosticsSyncTimeoutMs: 10_000,
      });
      const sourcePrincipal = {
        runnerId: "computer-source",
        credentialGeneration: 0,
        tenantOwners: [
          { tenantId: "tenant-acme", ownerActorId: "actor-alice" },
        ],
      };
      const targetPrincipal = {
        runnerId: "computer-target",
        credentialGeneration: 0,
        tenantOwners: [
          { tenantId: "tenant-acme", ownerActorId: "actor-alice" },
        ],
      };
      const registry = testRegistryOf(gateway);
      registry.enroll({
        computerId: "computer-source",
        tenantId: "tenant-acme",
        ownerActorId: "actor-alice",
      });
      registry.enroll({
        computerId: "computer-target",
        tenantId: "tenant-acme",
        ownerActorId: "actor-alice",
      });
      placeAgent(gateway, {
        ...placement({
          agentId: "agent-b",
          runtime: { type: "codex" },
          assignmentRevision: 1,
        }),
        computerId: "computer-source",
      });

      let markRemoveBlocked!: () => void;
      const removeBlocked = new Promise<void>((resolve) => {
        markRemoveBlocked = resolve;
      });
      let releaseRemove!: () => void;
      const removeGate = new Promise<void>((resolve) => {
        releaseRemove = resolve;
      });
      const peerSource1 = new RecordingPeer();
      const origSource1Send = peerSource1.send.bind(peerSource1);
      vi.spyOn(peerSource1, "send").mockImplementation(async (envelope) => {
        if (envelope.type === "agent_runner.remove") {
          markRemoveBlocked();
          await removeGate;
        }
        return origSource1Send(envelope);
      });

      const connSource1 = await gateway.acceptConnection(
        sourcePrincipal,
        {
          ...hello(),
          runner_id: "computer-source",
          daemon_version: daemonVersion,
          runtimes: ["codex"],
          runtime_diagnostics: runtimeDiagnostics({ ready: ["codex"] }),
        },
        peerSource1,
      );
      const sourceEnsure1 = requireCommand(peerSource1, "agent_runner.ensure");
      await acknowledgeReady(connSource1, sourceEnsure1);

      let connTarget: RunnerGatewayConnection | undefined;
      let peerTarget: RecordingPeer | undefined;
      if (oldAction === "migrate") {
        peerTarget = new RecordingPeer();
        connTarget = await gateway.acceptConnection(
          targetPrincipal,
          {
            ...hello(),
            runner_id: "computer-target",
            daemon_version: daemonVersion,
            runtimes: ["codex"],
            runtime_diagnostics: runtimeDiagnostics({ ready: ["codex"] }),
          },
          peerTarget,
        );
      }

      // Start older A2 mutation and block it inside epoch 1's agent_runner.remove (rev 2).
      const oldMutationPromise =
        oldAction === "noteAgentPlacement"
          ? gateway.noteAgentPlacement("agent-b", "computer-target")
          : gateway.ensureReadyLocalAgentRunner(
              localRequirement("agent-b", {
                computerId: "computer-target",
                runtimeType: "codex",
                assignmentRevision: 2,
              }),
            );
      await removeBlocked;

      // While old A2 is blocked in B1's remove write, TeamHub assigns authoritative
      // B3 (assignment_revision=3) to source and epoch 2 starts a brand-new connect
      // handshake fetching B3, paused at welcome or registration.snapshot.
      placeAgent(gateway, {
        ...placement({
          agentId: "agent-b",
          runtime: { type: "codex" },
          assignmentRevision: 3,
        }),
        computerId: "computer-source",
      });
      let markPaused!: () => void;
      const paused = new Promise<void>((resolve) => {
        markPaused = resolve;
      });
      let releasePause!: () => void;
      const pauseGate = new Promise<void>((resolve) => {
        releasePause = resolve;
      });
      const targetFrameType =
        pauseStage === "welcome"
          ? "runner.welcome"
          : "runtime.registration.snapshot";
      const peerSource2 = new RecordingPeer();
      const origSource2Send = peerSource2.send.bind(peerSource2);
      vi.spyOn(peerSource2, "send").mockImplementation(async (envelope) => {
        if (envelope.type === targetFrameType) {
          markPaused();
          await pauseGate;
        }
        return origSource2Send(envelope);
      });

      const acceptingSource2 = gateway.acceptConnection(
        sourcePrincipal,
        {
          ...hello(),
          runner_id: "computer-source",
          daemon_version: daemonVersion,
          runtimes: ["codex"],
          runtime_diagnostics: runtimeDiagnostics({ ready: ["codex"] }),
          agent_runners: [
            {
              runner_id: "computer-source",
              tenant_id: "tenant-acme",
              agent_id: "agent-b",
              registration_id: sourceEnsure1.registration_id,
              assignment_revision: 1,
              runner_revision: 1,
              workspace_grant_id: sourceEnsure1.workspace_grant_id,
              runtime: sourceEnsure1.runtime,
              state: "ready",
              runner_pid: 4401,
            },
          ],
        },
        peerSource2,
      );
      await paused;

      // Release the older epoch 1 remove write FIRST so the old A2 mutation completes
      // while epoch 2's newer connect token is still alive in #inFlightConnects.
      releaseRemove();
      if (oldAction === "migrate") {
        const targetEnsure = await vi.waitFor(() =>
          requireCommand(peerTarget!, "agent_runner.ensure"),
        );
        await acknowledgeReady(connTarget!, targetEnsure);
      }
      await oldMutationPromise;

      // Now release epoch 2's handshake: it MUST keep authoritative B3 (never emit
      // a bogus remove3 and never drop ensure for assignment_revision=3).
      releasePause();
      const connSource2 = await acceptingSource2;
      expect(commands(peerSource2, "agent_runner.remove")).toHaveLength(0);
      const sourceEnsureB3 = requireCommand(peerSource2, "agent_runner.ensure");
      expect(sourceEnsureB3).toMatchObject({
        agent_id: "agent-b",
        assignment_revision: 3,
        runner_revision: 3,
      });
      await acknowledgeReady(connSource2, sourceEnsureB3);

      await expect(
        gateway.startOperation({
          ...operationTarget({
            agentId: "agent-b",
            runtime: { type: "codex" },
          }),
          runnerId: "computer-source",
        }),
      ).resolves.toMatchObject({ operationId: expect.any(String) });
      const opStarts = peerSource2.sent.filter(
        (
          frame,
        ): frame is Extract<
          AgentToDaemonEnvelope,
          { type: "operation.start" }
        > => frame.type === "operation.start",
      );
      expect(opStarts).toHaveLength(1);
      expect(opStarts[0]).toMatchObject({
        agent_id: "agent-b",
        assignment_revision: 3,
        runner_revision: 3,
      });

      connSource2.disconnect();
      connTarget?.disconnect();
    },
  );

  it.each([
    ["dev", "stale-b1", "same-runtime"],
    ["dev", "stale-b1", "switch-runtime"],
    ["dev", "empty", "same-runtime"],
    ["dev", "empty", "switch-runtime"],
    ["0.87.0", "stale-b1", "same-runtime"],
    ["0.87.0", "stale-b1", "switch-runtime"],
    ["0.87.0", "empty", "same-runtime"],
    ["0.87.0", "empty", "switch-runtime"],
  ] as const)(
    "never rolls back an already-ensured same-computer B2 placement to stale B1 when a reconnect registry read was delayed (daemon %s, hello %s, %s)",
    async (daemonVersion, helloSnapshot, upgradeKind) => {
      const gateway = createTestRunnerGateway({
        heartbeatIntervalMs: 1_000,
        initialRuntimeDiagnosticsSyncTimeoutMs: 10_000,
      });
      const sourcePrincipal = {
        runnerId: "computer-source",
        credentialGeneration: 0,
        tenantOwners: [
          { tenantId: "tenant-acme", ownerActorId: "actor-alice" },
        ],
      };
      const registry = testRegistryOf(gateway);
      registry.enroll({
        computerId: "computer-source",
        tenantId: "tenant-acme",
        ownerActorId: "actor-alice",
      });
      placeAgent(gateway, {
        ...placement({
          agentId: "agent-b",
          runtime: { type: "codex" },
          assignmentRevision: 1,
        }),
        computerId: "computer-source",
      });

      const makeHello = (agentRunners: RunnerHello["agent_runners"] = []) => ({
        ...hello(),
        runner_id: "computer-source",
        daemon_version: daemonVersion,
        runtimes: ["codex", "claude"] as RunnerHello["runtimes"],
        runtime_diagnostics: runtimeDiagnostics({
          ready: ["codex", "claude"],
        }),
        agent_runners: agentRunners,
      });

      // Epoch 1 connects and holds B1 (assignment_revision=1, runner_revision=1).
      const peerSource1 = new RecordingPeer();
      const connSource1 = await gateway.acceptConnection(
        sourcePrincipal,
        makeHello(),
        peerSource1,
      );
      const sourceEnsure1 = requireCommand(peerSource1, "agent_runner.ensure");
      expect(sourceEnsure1).toMatchObject({
        agent_id: "agent-b",
        assignment_revision: 1,
        runner_revision: 1,
      });
      await acknowledgeReady(connSource1, sourceEnsure1);

      // Delay epoch 2's computerRegistry.connect() return AFTER it has already
      // read the stale B1 (assignment_revision=1) placement snapshot.
      let markConnectDelayed!: () => void;
      const connectDelayed = new Promise<void>((resolve) => {
        markConnectDelayed = resolve;
      });
      let releaseConnect!: () => void;
      const connectGate = new Promise<void>((resolve) => {
        releaseConnect = resolve;
      });
      const origConnect = registry.connect.bind(registry);
      let interceptNext = true;
      vi.spyOn(registry, "connect").mockImplementation(async (input) => {
        const result = await origConnect(input);
        if (interceptNext && input.computerId === "computer-source") {
          interceptNext = false;
          markConnectDelayed();
          await connectGate;
        }
        return result;
      });

      const peerSource2 = new RecordingPeer();
      const acceptingSource2 = gateway.acceptConnection(
        sourcePrincipal,
        makeHello(
          helloSnapshot === "stale-b1"
            ? [
                {
                  runner_id: "computer-source",
                  tenant_id: "tenant-acme",
                  agent_id: "agent-b",
                  registration_id: sourceEnsure1.registration_id,
                  assignment_revision: 1,
                  runner_revision: 1,
                  workspace_grant_id: sourceEnsure1.workspace_grant_id,
                  runtime: sourceEnsure1.runtime,
                  state: "ready",
                  runner_pid: 4501,
                },
              ]
            : [],
        ),
        peerSource2,
      );
      await connectDelayed;

      // While epoch 2 is blocked holding stale B1, live epoch 1 upgrades the
      // same computer to B2 (assignment_revision=2) and ACKs ready!
      const b2RuntimeType =
        upgradeKind === "switch-runtime" ? "claude" : "codex";
      placeAgent(gateway, {
        ...placement({
          agentId: "agent-b",
          runtime: { type: b2RuntimeType },
          assignmentRevision: 2,
        }),
        computerId: "computer-source",
      });
      const ensureB2Promise = gateway.ensureReadyLocalAgentRunner(
        localRequirement("agent-b", {
          computerId: "computer-source",
          runtimeType: b2RuntimeType,
          assignmentRevision: 2,
        }),
      );
      const sourceEnsureB2OnEpoch1 = await vi.waitFor(() => {
        const match = commands(peerSource1, "agent_runner.ensure").find(
          (cmd) => cmd.runner_revision === 2,
        );
        if (!match) {
          throw new Error("Expected agent_runner.ensure rev 2 on epoch 1");
        }
        return match;
      });
      expect(sourceEnsureB2OnEpoch1).toMatchObject({
        agent_id: "agent-b",
        assignment_revision: 2,
        runner_revision: 2,
        runtime: { type: b2RuntimeType },
      });
      await acknowledgeReady(connSource1, sourceEnsureB2OnEpoch1);
      await expect(ensureB2Promise).resolves.toBe(2);

      // Now unblock epoch 2's delayed registry return carrying stale B1.
      // Even under dev pending=true, epoch 2 must NEVER emit assignment_revision=1
      // and must reconcile directly to authoritative B2 (runner_revision=3, assignment_revision=2).
      releaseConnect();
      const connSource2 = await acceptingSource2;
      const epoch2Ensures = commands(peerSource2, "agent_runner.ensure");
      expect(epoch2Ensures.some((cmd) => cmd.assignment_revision === 1)).toBe(
        false,
      );
      expect(epoch2Ensures).toHaveLength(1);
      expect(epoch2Ensures[0]).toMatchObject({
        agent_id: "agent-b",
        assignment_revision: 2,
        runner_revision: 3,
        runtime: { type: b2RuntimeType },
      });
      await acknowledgeReady(connSource2, epoch2Ensures[0]!);

      if (daemonVersion === "dev") {
        await connSource2.receive({
          type: "runner.runtime_diagnostics",
          protocol_version: "2",
          runner_id: "computer-source",
          sent_at: "2026-07-30T00:00:01.000Z",
          revision: 1,
          runtime_diagnostics_pending: true,
          runtime_diagnostics: runtimeDiagnostics({
            ready: ["codex", "claude"],
          }),
        });
        await connSource2.receive({
          type: "runner.runtime_diagnostics",
          protocol_version: "2",
          runner_id: "computer-source",
          sent_at: "2026-07-30T00:00:02.000Z",
          revision: 2,
          runtime_diagnostics_pending: false,
          runtime_diagnostics: runtimeDiagnostics({
            ready: ["codex", "claude", "antigravity"],
          }),
        });
        expect(
          commands(peerSource2, "agent_runner.ensure").some(
            (cmd) => cmd.assignment_revision === 1,
          ),
        ).toBe(false);
      }

      // Operation dispatch on epoch 2 uses authoritative B2 (never stale rev 1).
      await expect(
        gateway.startOperation({
          ...operationTarget({
            agentId: "agent-b",
            runtime: { type: b2RuntimeType },
          }),
          runnerId: "computer-source",
        }),
      ).resolves.toMatchObject({ operationId: expect.any(String) });
      const opStarts = peerSource2.sent.filter(
        (
          frame,
        ): frame is Extract<
          AgentToDaemonEnvelope,
          { type: "operation.start" }
        > => frame.type === "operation.start",
      );
      expect(opStarts).toHaveLength(1);
      expect(opStarts[0]).toMatchObject({
        agent_id: "agent-b",
        assignment_revision: 2,
        runner_revision: 3,
        runtime_type: b2RuntimeType,
      });

      connSource2.disconnect();
    },
  );

  it.each([
    ["noteAgentPlacement", "with-note-b3", "dev"],
    ["noteAgentPlacement", "with-note-b3", "0.87.0"],
    ["noteAgentPlacement", "registry-only-b3", "dev"],
    ["noteAgentPlacement", "registry-only-b3", "0.87.0"],
    ["migrate", "with-note-b3", "dev"],
    ["migrate", "with-note-b3", "0.87.0"],
    ["migrate", "registry-only-b3", "dev"],
    ["migrate", "registry-only-b3", "0.87.0"],
  ] as const)(
    "preserves and ensures authoritative B3 when A2->B3 happens after B connect token creation but before registry read (%s, %s, daemon %s)",
    async (leaveAction, returnMode, daemonVersion) => {
      const gateway = createTestRunnerGateway({
        heartbeatIntervalMs: 1_000,
        initialRuntimeDiagnosticsSyncTimeoutMs: 10_000,
      });
      const sourcePrincipal = {
        runnerId: "computer-source",
        credentialGeneration: 0,
        tenantOwners: [
          { tenantId: "tenant-acme", ownerActorId: "actor-alice" },
        ],
      };
      const targetPrincipal = {
        runnerId: "computer-target",
        credentialGeneration: 0,
        tenantOwners: [
          { tenantId: "tenant-acme", ownerActorId: "actor-alice" },
        ],
      };
      const registry = testRegistryOf(gateway);
      registry.enroll({
        computerId: "computer-source",
        tenantId: "tenant-acme",
        ownerActorId: "actor-alice",
      });
      registry.enroll({
        computerId: "computer-target",
        tenantId: "tenant-acme",
        ownerActorId: "actor-alice",
      });
      placeAgent(gateway, {
        ...placement({
          agentId: "agent-b",
          runtime: { type: "codex" },
          assignmentRevision: 1,
        }),
        computerId: "computer-source",
      });

      // Epoch 1 on source holds B1 (assignment_revision=1, runner_revision=1).
      const peerSource1 = new RecordingPeer();
      const connSource1 = await gateway.acceptConnection(
        sourcePrincipal,
        {
          ...hello(),
          runner_id: "computer-source",
          daemon_version: daemonVersion,
          runtimes: ["codex"],
          runtime_diagnostics: runtimeDiagnostics({ ready: ["codex"] }),
        },
        peerSource1,
      );
      const sourceEnsure1 = requireCommand(peerSource1, "agent_runner.ensure");
      await acknowledgeReady(connSource1, sourceEnsure1);

      let connTarget: RunnerGatewayConnection | undefined;
      let peerTarget: RecordingPeer | undefined;
      if (leaveAction === "migrate") {
        peerTarget = new RecordingPeer();
        connTarget = await gateway.acceptConnection(
          targetPrincipal,
          {
            ...hello(),
            runner_id: "computer-target",
            daemon_version: daemonVersion,
            runtimes: ["codex"],
            runtime_diagnostics: runtimeDiagnostics({ ready: ["codex"] }),
          },
          peerTarget,
        );
      }

      // Pause epoch 2's computerRegistry.connect() BEFORE it reads the registry
      // (so beginConnectionPlacements has already created B's connect token).
      let markBeforeRead!: () => void;
      const beforeRead = new Promise<void>((resolve) => {
        markBeforeRead = resolve;
      });
      let releaseRead!: () => void;
      const readGate = new Promise<void>((resolve) => {
        releaseRead = resolve;
      });
      const origConnect = registry.connect.bind(registry);
      let interceptNext = true;
      vi.spyOn(registry, "connect").mockImplementation(async (input) => {
        if (interceptNext && input.computerId === "computer-source") {
          interceptNext = false;
          markBeforeRead();
          await readGate;
        }
        return origConnect(input);
      });

      const peerSource2 = new RecordingPeer();
      const acceptingSource2 = gateway.acceptConnection(
        sourcePrincipal,
        {
          ...hello(),
          runner_id: "computer-source",
          daemon_version: daemonVersion,
          runtimes: ["codex"],
          runtime_diagnostics: runtimeDiagnostics({ ready: ["codex"] }),
          agent_runners: [
            {
              runner_id: "computer-source",
              tenant_id: "tenant-acme",
              agent_id: "agent-b",
              registration_id: sourceEnsure1.registration_id,
              assignment_revision: 1,
              runner_revision: 1,
              workspace_grant_id: sourceEnsure1.workspace_grant_id,
              runtime: sourceEnsure1.runtime,
              state: "ready",
              runner_pid: 4601,
            },
          ],
        },
        peerSource2,
      );
      await beforeRead;

      // While epoch 2's connect token already exists (before registry read),
      // execute A2 -> B3 so the subsequent registry read returns authoritative B3.
      placeAgent(gateway, {
        ...placement({
          agentId: "agent-b",
          runtime: { type: "codex" },
          assignmentRevision: 2,
        }),
        computerId: "computer-target",
      });
      if (leaveAction === "noteAgentPlacement") {
        await gateway.noteAgentPlacement("agent-b", "computer-target");
      } else {
        const migratePromise = gateway.ensureReadyLocalAgentRunner(
          localRequirement("agent-b", {
            computerId: "computer-target",
            runtimeType: "codex",
            assignmentRevision: 2,
          }),
        );
        const targetEnsure = await vi.waitFor(() =>
          requireCommand(peerTarget!, "agent_runner.ensure"),
        );
        await acknowledgeReady(connTarget!, targetEnsure);
        await expect(migratePromise).resolves.toBe(1);
      }

      // Source epoch 1 received remove (rev 2) during A2.
      const sourceRemove1 = requireCommand(peerSource1, "agent_runner.remove");
      expect(sourceRemove1.runner_revision).toBe(2);

      // Now assign authoritative B3 (assignment_revision=3) back to source.
      placeAgent(gateway, {
        ...placement({
          agentId: "agent-b",
          runtime: { type: "codex" },
          assignmentRevision: 3,
        }),
        computerId: "computer-source",
      });
      if (returnMode === "with-note-b3") {
        await gateway.noteAgentPlacement("agent-b", "computer-source");
        if (leaveAction === "migrate") {
          const targetRemove = requireCommand(
            peerTarget!,
            "agent_runner.remove",
          );
          await connTarget!.receive(
            runnerOutcome(targetRemove, {
              type: "agent_runner.state",
              state: "removed",
            }),
          );
        }
      }

      // Now allow epoch 2's registry.connect() to read & return authoritative B3!
      // Because B3 has assignment_revision=3 >= required min revision, epoch 2
      // MUST keep and ensure B3 (never drop ensure or emit a bogus remove).
      releaseRead();
      const connSource2 = await acceptingSource2;
      expect(commands(peerSource2, "agent_runner.remove")).toHaveLength(0);
      const sourceEnsureB3 = requireCommand(peerSource2, "agent_runner.ensure");
      expect(sourceEnsureB3).toMatchObject({
        agent_id: "agent-b",
        assignment_revision: 3,
        runner_revision: 3,
      });
      await acknowledgeReady(connSource2, sourceEnsureB3);

      await expect(
        gateway.startOperation({
          ...operationTarget({
            agentId: "agent-b",
            runtime: { type: "codex" },
          }),
          runnerId: "computer-source",
        }),
      ).resolves.toMatchObject({ operationId: expect.any(String) });
      const opStarts = peerSource2.sent.filter(
        (
          frame,
        ): frame is Extract<
          AgentToDaemonEnvelope,
          { type: "operation.start" }
        > => frame.type === "operation.start",
      );
      expect(opStarts).toHaveLength(1);
      expect(opStarts[0]).toMatchObject({
        agent_id: "agent-b",
        assignment_revision: 3,
        runner_revision: 3,
      });

      connSource2.disconnect();
      connTarget?.disconnect();
    },
  );

  it("does not arm the initial diagnostics barrier for the previous release", async () => {
    const gateway = createTestRunnerGateway({ heartbeatIntervalMs: 1_000 });
    placeAgent(gateway, placement({ agentId: "agent-legacy" }));
    const peer = new RecordingPeer();
    const connection = await gateway.acceptConnection(
      principal(),
      {
        ...hello(),
        daemon_version: "0.87.0",
        runtimes: ["codex"],
        runtime_diagnostics: runtimeDiagnostics({ ready: ["codex"] }),
      },
      peer,
    );
    const ensure = await vi.waitFor(() =>
      requireCommand(peer, "agent_runner.ensure"),
    );
    await acknowledgeReady(connection, ensure);
    connection.disconnect();
  });

  it("waits for both diagnostics and DSH barriers while merging reported runners", async () => {
    const refreshPlacements = vi.spyOn(
      AgentRunnerLifecycle.prototype,
      "refreshComputerPlacements",
    );
    const dshModel = "deepseek-official/deepseek-chat";
    const gateway = createTestRunnerGateway({
      heartbeatIntervalMs: 1_000,
      postWelcomeDshSyncTimeoutMs: 1_000,
    });
    placeAgent(
      gateway,
      placement({
        agentId: "agent-dsh-dual-barrier",
        runtime: { type: "dsh", model: dshModel },
      }),
    );
    const reportedRunner = (agentId: string, runnerRevision: number) => ({
      runner_id: "computer-local",
      tenant_id: "tenant-acme",
      agent_id: agentId,
      runner_revision: runnerRevision,
      registration_id: testRegistrationId("dsh"),
      assignment_revision: 1,
      workspace_grant_id: "grant-repo",
      runtime: { type: "dsh" as const, model: dshModel },
      state: "ready" as const,
      runner_pid: 400 + runnerRevision,
    });
    const dshDiagnostics = [
      ...runtimeDiagnostics({ ready: ["codex"] }),
      {
        type: "dsh" as const,
        status: "ready" as const,
        protocol: "acp" as const,
        version: "0.3.0-rc.4",
        checked_at: "2026-07-30T00:00:05.000Z",
        models: [
          {
            id: dshModel,
            label: "DeepSeek Chat",
            is_default: true,
            allowed_reasoning_effort: ["low", "high"],
          },
        ],
      },
    ] as RunnerHello["runtime_diagnostics"];
    const peer = new RecordingPeer();
    const connection = await gateway.acceptConnection(
      principal(),
      {
        ...hello(),
        daemon_version: "dev",
        runtimes: ["codex"],
        runtime_diagnostics: runtimeDiagnostics({ ready: ["codex"] }),
      },
      peer,
    );
    const readiness = gateway.ensureReadyLocalAgentRunner({
      agentId: "agent-dsh-dual-barrier",
      modelId: dshModel,
      placement: {
        type: "local",
        tenantId: "tenant-acme",
        ownerActorId: "actor-alice",
        computerId: "computer-local",
        runtimeType: "dsh",
        workspaceGrantId: "grant-repo",
        assignmentRevision: 1,
      },
    });

    await connection.receive({
      type: "runner.runtime_diagnostics",
      protocol_version: "2",
      runner_id: "computer-local",
      sent_at: "2026-07-30T00:00:01.000Z",
      revision: 1,
      runtime_diagnostics: runtimeDiagnostics({ ready: ["codex"] }),
      runtime_diagnostics_pending: true,
      agent_runners: [reportedRunner("agent-window-orphan", 4)],
    });
    await flushEventLoopTurns();
    expect(peer.sent.some(({ type }) => type === "agent_runner.ensure")).toBe(
      false,
    );
    expect(peer.sent.some(({ type }) => type === "agent_runner.remove")).toBe(
      false,
    );

    await connection.receive({
      type: "runner.runtime_diagnostics",
      protocol_version: "2",
      runner_id: "computer-local",
      sent_at: "2026-07-30T00:00:05.000Z",
      revision: 2,
      runtime_diagnostics: dshDiagnostics,
      runtime_diagnostics_pending: false,
      agent_runners: [reportedRunner("agent-frame-orphan", 5)],
    });
    const ensure = await vi.waitFor(() =>
      requireCommand(peer, "agent_runner.ensure"),
    );
    const refreshedAgentIds = refreshPlacements.mock.calls.flatMap(
      ([, snapshots]) => snapshots?.map((snapshot) => snapshot.agent_id) ?? [],
    );
    expect(refreshedAgentIds).toEqual(
      expect.arrayContaining(["agent-window-orphan", "agent-frame-orphan"]),
    );
    await acknowledgeReady(connection, ensure);
    await expect(readiness).resolves.toBe(1);
    connection.disconnect();
  });

  it("completes Local Agent readiness only after the Daemon confirms the Agent Runner", async () => {
    const gateway = createTestRunnerGateway({ heartbeatIntervalMs: 1_000 });
    const peer = new RecordingPeer();
    const connection = await gateway.acceptConnection(
      principal(),
      hello(),
      peer,
    );
    let settled = false;
    const readiness = gateway
      .ensureReadyLocalAgentRunner(localRequirement("agent-pending"))
      .finally(() => {
        settled = true;
      });
    const ensure = await vi.waitFor(() =>
      requireCommand(peer, "agent_runner.ensure"),
    );
    expect(settled).toBe(false);
    await acknowledgeReady(connection, ensure);
    await expect(readiness).resolves.toBe(1);
  });

  it("cancels a pending readiness waiter without poisoning a retry", async () => {
    const gateway = createTestRunnerGateway({ heartbeatIntervalMs: 1_000 });
    const peer = new RecordingPeer();
    const connection = await gateway.acceptConnection(
      principal(),
      hello(),
      peer,
    );
    const controller = new AbortController();
    const cancellation = new Error("Context preparation failed");
    const cancelled = gateway.ensureReadyLocalAgentRunner({
      ...localRequirement("agent-cancelled"),
      signal: controller.signal,
    });
    await vi.waitFor(() => requireCommand(peer, "agent_runner.ensure"));
    controller.abort(cancellation);
    await expect(cancelled).rejects.toBe(cancellation);

    const retry = gateway.ensureReadyLocalAgentRunner(
      localRequirement("agent-cancelled"),
    );
    await acknowledgeReady(
      connection,
      requireCommand(peer, "agent_runner.ensure"),
    );
    await expect(retry).resolves.toBe(1);
  });

  it("retries a failed Agent Runner ensure with a higher revision", async () => {
    const gateway = createTestRunnerGateway({ heartbeatIntervalMs: 1_000 });
    const peer = new RecordingPeer();
    const connection = await gateway.acceptConnection(
      principal(),
      hello(),
      peer,
    );
    const first = gateway.ensureReadyLocalAgentRunner(
      localRequirement("agent-retry"),
    );
    const firstEnsure = await vi.waitFor(() =>
      requireCommand(peer, "agent_runner.ensure"),
    );
    await connection.receive(
      runnerOutcome(firstEnsure, {
        type: "agent_runner.state",
        state: "failed",
        error: {
          code: "agent_runner_lifecycle_failed",
          message: "Runtime failed to start",
          retryable: true,
        },
      }),
    );
    await expect(first).rejects.toThrow("Runtime failed to start");

    const second = gateway.ensureReadyLocalAgentRunner(
      localRequirement("agent-retry"),
    );
    await vi.waitFor(() =>
      expect(commands(peer, "agent_runner.ensure")).toHaveLength(2),
    );
    const secondEnsure = requireCommand(peer, "agent_runner.ensure");
    expect(secondEnsure.runner_revision).toBe(firstEnsure.runner_revision + 1);
    await acknowledgeReady(connection, secondEnsure);
    await expect(second).resolves.toBe(firstEnsure.runner_revision + 1);
  });

  it("sends a change made during reconciliation once the first batch settles", async () => {
    const gateway = createTestRunnerGateway({ heartbeatIntervalMs: 1_000 });
    placeAgent(gateway, placement());
    const peer = new RecordingPeer();
    const connection = await gateway.acceptConnection(
      principal(),
      hello(),
      peer,
    );
    const firstEnsure = requireCommand(peer, "agent_runner.ensure");
    const changing = gateway.ensureReadyLocalAgentRunner(
      localRequirement("agent-reviewer", { runtimeType: "claude" }),
    );
    const writer = gateway.ensureReadyLocalAgentRunner(
      localRequirement("agent-writer"),
    );
    // Both changes wait behind the batch the connection sent at hello.
    await flushEventLoopTurns();
    expect(commands(peer, "agent_runner.ensure")).toHaveLength(1);
    await acknowledgeReady(connection, firstEnsure);
    await vi.waitFor(() =>
      expect(commands(peer, "agent_runner.ensure")).toHaveLength(3),
    );
    const [, reviewer, second] = commands(peer, "agent_runner.ensure");
    expect(reviewer).toMatchObject({
      agent_id: "agent-reviewer",
      runner_revision: 2,
      runtime: { type: "claude" },
    });
    expect(second).toMatchObject({
      agent_id: "agent-writer",
      runner_revision: 1,
    });
    await acknowledgeReady(connection, reviewer!);
    await acknowledgeReady(connection, second!);
    await expect(changing).resolves.toBe(2);
    await expect(writer).resolves.toBe(1);
  });

  it("removes an unplaced Runner before an Agent placed there again is ensured", async () => {
    const gateway = createTestRunnerGateway({ heartbeatIntervalMs: 1_000 });
    const peer = new RecordingPeer();
    const connection = await gateway.acceptConnection(
      principal(),
      hello([readyRunner("agent-orphan", 3, "registration-deleted")]),
      peer,
    );
    const cleanup = requireCommand(peer, "agent_runner.remove");
    expect(cleanup).toMatchObject({ runner_revision: 4 });
    expect(cleanup).not.toHaveProperty("registration_id");

    const readiness = gateway.ensureReadyLocalAgentRunner(
      localRequirement("agent-orphan"),
    );
    await vi.waitFor(() =>
      expect(commands(peer, "agent_runner.ensure")).toHaveLength(0),
    );
    await acknowledgeRemoved(connection, cleanup);
    const ensure = await vi.waitFor(() =>
      requireCommand(peer, "agent_runner.ensure"),
    );
    expect(ensure).toMatchObject({
      runner_revision: 5,
      registration_id: testRegistrationId("codex"),
    });
    await acknowledgeReady(connection, ensure);
    await expect(readiness).resolves.toBe(5);
    expect(peer.closed).toEqual([]);
  });

  it("fails closed on stale connection epochs and Runner revisions", async () => {
    const gateway = createTestRunnerGateway({ heartbeatIntervalMs: 1_000 });
    placeAgent(gateway, placement());
    const peer = new RecordingPeer();
    const connection = await gateway.acceptConnection(
      principal(),
      hello(),
      peer,
    );
    const ensure = requireCommand(peer, "agent_runner.ensure");
    await expect(
      connection.receive({
        ...runnerOutcome(ensure, {
          type: "agent_runner.state",
          state: "ready",
          runner_pid: 101,
        }),
        runner_revision: ensure.runner_revision + 1,
      }),
    ).rejects.toBeInstanceOf(RunnerGatewayProtocolError);
    expect(peer.closed).toEqual([
      { code: 1002, reason: "Runner protocol violation" },
    ]);

    const recoveryPeer = new RecordingPeer();
    const recovery = await gateway.acceptConnection(
      principal(),
      hello(),
      recoveryPeer,
    );
    const recoveryEnsure = requireCommand(recoveryPeer, "agent_runner.ensure");
    await expect(
      recovery.receive({
        ...runnerOutcome(recoveryEnsure, {
          type: "agent_runner.state",
          state: "ready",
          runner_pid: 102,
        }),
        connection_epoch: recoveryEnsure.connection_epoch - 1,
      }),
    ).rejects.toBeInstanceOf(RunnerGatewayProtocolError);
  });

  it("requires the ready Agent Runner placement, Runtime, model and grant to match the Operation", async () => {
    const gateway = createTestRunnerGateway({ heartbeatIntervalMs: 1_000 });
    placeAgent(
      gateway,
      placement({
        runtime: { type: "codex", model: "gpt-fast", reasoning_effort: "none" },
      }),
    );
    const greeting = hello();
    for (const diagnostic of greeting.runtime_diagnostics)
      if (diagnostic.type === "codex")
        diagnostic.models = ["gpt-fast", "gpt-deep"].map((id) => ({
          id,
          label: id,
          allowed_reasoning_effort: ["none", "low", "medium", "high"],
          default_reasoning_effort: "none",
        }));
    const peer = new RecordingPeer();
    const connection = await gateway.acceptConnection(
      principal(),
      greeting,
      peer,
    );
    const ensure = requireCommand(peer, "agent_runner.ensure");
    expect(ensure.runtime).toEqual({
      type: "codex",
      model: "gpt-fast",
      reasoning_effort: "none",
    });
    await acknowledgeReady(connection, ensure);

    for (const target of [
      operationTarget({ runtime: { type: "codex", model: "gpt-deep" } }),
      operationTarget({ workspaceGrantId: "grant-readonly" }),
      operationTarget({ runtime: { type: "claude" } }),
    ])
      await expect(gateway.startOperation(target)).rejects.toThrow(
        "Agent Runner placement does not match Operation",
      );
    const runtime = {
      type: "codex",
      model: "gpt-fast",
      reasoning_effort: "xhigh",
    } as const;
    const target = operationTarget({ runtime });
    expect(
      gateway.prepareProvider(target, {
        runtime,
        sessionOptions: { thread_name: "Reviewer" },
        session: { threadId: "thread-existing" },
        contextViewRef: { view_digest: "a".repeat(64) },
      }),
    ).toBeDefined();
    const operation = await gateway.startOperation(target);
    void operation.result.catch(() => undefined);
    const start = peer.sent.find(({ type }) => type === "operation.start");
    if (start?.type !== "operation.start")
      throw new Error("Expected operation.start");
    expect(start.runner_revision).toBe(ensure.runner_revision);
    expect(start.request.runtime).toEqual({
      ...runtime,
      reasoning_effort: "high",
    });
    expect(commands(peer, "agent_runner.ensure")).toHaveLength(1);
    connection.disconnect();
  });

  it.each(["codex", "claude"] as const)(
    "fences a ready %s Agent when authentication is required and admits it after recovery",
    async (runtimeType) => {
      const gateway = createTestRunnerGateway({ heartbeatIntervalMs: 1_000 });
      placeAgent(gateway, placement({ runtime: { type: runtimeType } }));
      const peer = new RecordingPeer();
      const connection = await gateway.acceptConnection(
        principal(),
        {
          ...hello(),
          runtimes: [runtimeType],
          runtime_diagnostics: runtimeDiagnostics({ ready: [runtimeType] }),
        },
        peer,
      );
      await acknowledgeReady(
        connection,
        requireCommand(peer, "agent_runner.ensure"),
      );
      await connection.receive({
        type: "runner.runtime_diagnostics",
        protocol_version: "2",
        runner_id: "computer-local",
        revision: 1,
        sent_at: "2026-07-30T00:00:15.000Z",
        runtime_diagnostics: runtimeDiagnostics({
          authenticationRequired: [runtimeType],
          ready: [],
        }),
      });
      await expect(
        gateway.startOperation(
          operationTarget({ runtime: { type: runtimeType } }),
        ),
      ).rejects.toBeInstanceOf(LocalRuntimeAuthenticationRequiredError);
      await connection.receive({
        type: "runner.runtime_diagnostics",
        protocol_version: "2",
        runner_id: "computer-local",
        revision: 2,
        sent_at: "2026-07-30T00:00:30.000Z",
        runtime_diagnostics: runtimeDiagnostics({ ready: [runtimeType] }),
      });
      await expect(
        gateway.startOperation(
          operationTarget({ runtime: { type: runtimeType } }),
        ),
      ).resolves.toBeDefined();
    },
  );

  it.each(["codex", "claude"] as const)(
    "enforces owner and workspace-grant authorization before %s authentication_required on startOperation",
    async (runtimeType) => {
      const gateway = createTestRunnerGateway({ heartbeatIntervalMs: 1_000 });
      placeAgent(gateway, placement({ runtime: { type: runtimeType } }));
      const peer = new RecordingPeer();
      const connection = await gateway.acceptConnection(
        principal(),
        {
          ...hello(),
          runtimes: [runtimeType],
          runtime_diagnostics: runtimeDiagnostics({ ready: [runtimeType] }),
          workspace_grants: [
            {
              grant_id: "grant-repo",
              tenant_id: "tenant-acme",
              mode: "workspace-write",
              scope: "owner",
            },
            {
              grant_id: "grant-ro",
              tenant_id: "tenant-acme",
              mode: "read-only",
              scope: "owner",
            },
          ],
        },
        peer,
      );
      await acknowledgeReady(
        connection,
        requireCommand(peer, "agent_runner.ensure"),
      );
      await connection.receive({
        type: "runner.runtime_diagnostics",
        protocol_version: "2",
        runner_id: "computer-local",
        revision: 1,
        sent_at: "2026-07-30T00:00:15.000Z",
        runtime_diagnostics: runtimeDiagnostics({
          authenticationRequired: [runtimeType],
          ready: [],
        }),
      });

      const revokedOwnerTarget = {
        ...operationTarget({ runtime: { type: runtimeType } }),
        ownerActorId: "actor-bob",
      };
      await expect(gateway.startOperation(revokedOwnerTarget)).rejects.toThrow(
        new RunnerWorkspaceGrantUnavailableError(),
      );
      await expect(
        gateway.startOperation(revokedOwnerTarget),
      ).rejects.not.toBeInstanceOf(LocalRuntimeAuthenticationRequiredError);

      const missingGrantTarget = operationTarget({
        runtime: { type: runtimeType },
        workspaceGrantId: "grant-missing",
      });
      await expect(gateway.startOperation(missingGrantTarget)).rejects.toThrow(
        new RunnerWorkspaceGrantUnavailableError(),
      );
      await expect(
        gateway.startOperation(missingGrantTarget),
      ).rejects.not.toBeInstanceOf(LocalRuntimeAuthenticationRequiredError);

      const readOnlyGrantTarget = operationTarget({
        runtime: { type: runtimeType },
        workspaceGrantId: "grant-ro",
      });
      await expect(gateway.startOperation(readOnlyGrantTarget)).rejects.toThrow(
        new RunnerWorkspaceGrantReadOnlyError(),
      );
      await expect(
        gateway.startOperation(readOnlyGrantTarget),
      ).rejects.not.toBeInstanceOf(LocalRuntimeAuthenticationRequiredError);

      await expect(
        gateway.startOperation(
          operationTarget({ runtime: { type: runtimeType } }),
        ),
      ).rejects.toMatchObject({
        name: "LocalRuntimeAuthenticationRequiredError",
        failure: {
          code: "authentication_required",
          runtime_type: runtimeType,
        },
      });
    },
  );
});

describe("RunnerGateway deletion and moves change only registration rows", () => {
  it("removes a deleted Agent's Runner from its connected Computer and retries a failed removal", async () => {
    const gateway = createTestRunnerGateway({ heartbeatIntervalMs: 1_000 });
    placeAgent(gateway, placement());
    const peer = new RecordingPeer();
    const connection = await gateway.acceptConnection(
      principal(),
      hello(),
      peer,
    );
    await acknowledgeReady(
      connection,
      requireCommand(peer, "agent_runner.ensure"),
    );

    await gateway.finalizeDeletedLocalAgentRunner("agent-reviewer");
    const remove = requireCommand(peer, "agent_runner.remove");
    expect(remove.runner_revision).toBe(2);
    await connection.receive(
      runnerOutcome(remove, {
        type: "agent_runner.state",
        state: "failed",
        error: {
          code: "agent_runner_lifecycle_failed",
          message: "Runner cleanup failed",
          retryable: true,
        },
      }),
    );
    await gateway.finalizeDeletedLocalAgentRunner("agent-reviewer");
    const retry = requireCommand(peer, "agent_runner.remove");
    expect(retry.runner_revision).toBe(3);
    await acknowledgeRemoved(connection, retry);
    await expect(gateway.startOperation(operationTarget())).rejects.toThrow(
      "Agent Runner desired state is not ready",
    );
  });

  it("removes the Runner from the connected Computer an Agent left", async () => {
    const gateway = createTestRunnerGateway({ heartbeatIntervalMs: 1_000 });
    placeAgent(gateway, placement());
    const peer = new RecordingPeer();
    const connection = await gateway.acceptConnection(
      principal(),
      hello(),
      peer,
    );
    await acknowledgeReady(
      connection,
      requireCommand(peer, "agent_runner.ensure"),
    );

    await gateway.noteAgentPlacement("agent-reviewer", "computer-other");
    const remove = requireCommand(peer, "agent_runner.remove");
    expect(remove).toMatchObject({
      agent_id: "agent-reviewer",
      runner_revision: 2,
    });
    await gateway.noteAgentPlacement("agent-reviewer", "computer-other");
    expect(commands(peer, "agent_runner.remove")).toHaveLength(1);
  });

  it("drops the late results of an Operation on a Computer the Agent left while it was offline", async () => {
    const gateway = createTestRunnerGateway({
      heartbeatIntervalMs: 1_000,
      operationCancelTimeoutMs: 60_000,
    });
    placeAgent(gateway, placement());
    const peer = new RecordingPeer();
    const connection = await gateway.acceptConnection(
      principal(),
      hello(),
      peer,
    );
    await acknowledgeReady(
      connection,
      requireCommand(peer, "agent_runner.ensure"),
    );
    const operation = await gateway.startOperation(operationTarget());
    const start = peer.sent.at(-1);
    if (start?.type !== "operation.start") throw new Error("Expected start");
    const result = operation.result.catch((error: unknown) => error);
    const events: string[] = [];
    const consuming = (async () => {
      for await (const event of operation.events) events.push(event.type);
    })();
    connection.disconnect();

    // TeamHub moves the Agent while this Computer is offline.
    testRegistryOf(gateway).unplace("agent-reviewer");
    const identity = {
      protocol_version: start.protocol_version,
      host_access: start.host_access,
      tenant_id: start.tenant_id,
      registration_id: start.registration_id,
      assignment_revision: start.assignment_revision,
      runner_id: start.runner_id,
      execution_context_key: start.execution_context_key,
      runtime_instance_id: start.runtime_instance_id,
      context_view_ref: start.context_view_ref,
      agent_id: start.agent_id,
      operation_id: start.operation_id,
      connection_epoch: start.connection_epoch,
      runner_revision: start.runner_revision,
      generation: start.generation,
      execution_lease_id: start.execution_lease_id,
      workspace_grant_id: start.workspace_grant_id,
      runtime_type: start.runtime_type,
    };
    const returning = new RecordingPeer();
    const reconnected = await gateway.acceptConnection(
      principal(),
      hello(
        [readyRunner("agent-reviewer", 1)],
        [
          {
            ...identity,
            kind: "run.start",
            last_emitted_seq: 0,
            last_acked_seq: 0,
          },
        ],
      ),
      returning,
    );
    const remove = requireCommand(returning, "agent_runner.remove");
    expect(remove).toMatchObject({
      agent_id: "agent-reviewer",
      runner_revision: 2,
    });
    await acknowledgeRemoved(reconnected, remove);

    // The Operation ended here and the Computer is asked to cancel it once.
    await expect(result).resolves.toMatchObject({ code: "agent_moved" });
    expect(
      returning.sent.filter(
        (frame) =>
          frame.type === "cancel" &&
          frame.target === "operation" &&
          frame.operation_id === start.operation_id,
      ),
    ).toHaveLength(1);
    expect(
      returning.sent.some(
        (frame) =>
          frame.type === "operation.start" &&
          frame.operation_id === start.operation_id,
      ),
    ).toBe(false);

    // The Computer's late result is acknowledged and never applied.
    await reconnected.receive({
      ...identity,
      type: "operation.accepted",
      command_id: start.command_id,
      runner_pid: 100,
      seq: 1,
    });
    await reconnected.receive({
      ...identity,
      type: "operation.completed",
      seq: 2,
      result: {
        type: "run",
        final_response: "late",
        session: { thread_id: "thread-late" },
      },
    } as unknown as DaemonToAgentEnvelope);
    expect(
      returning.sent
        .filter((frame) => frame.type === "operation.ack")
        .map((frame) =>
          frame.type === "operation.ack" ? frame.through_seq : 0,
        ),
    ).toEqual([1, 2]);
    await consuming;
    expect(events).toEqual([]);
    expect(returning.closed).toEqual([]);
  });

  it("keeps retained Operations alive on reconnect while an assigned placement awaits runtime catalog backfill", async () => {
    const gateway = createTestRunnerGateway({ heartbeatIntervalMs: 1_000 });
    placeAgent(gateway, placement());
    const peer = new RecordingPeer();
    const connection = await gateway.acceptConnection(
      principal(),
      hello(),
      peer,
    );
    const ensure = requireCommand(peer, "agent_runner.ensure");
    await acknowledgeReady(connection, ensure);

    const operation = await gateway.startOperation(operationTarget());
    const start = peer.sent.at(-1);
    if (start?.type !== "operation.start") throw new Error("Expected start");
    let settledError: unknown;
    const outcome = operation.result.catch((error: unknown) => {
      settledError = error;
    });
    connection.disconnect();

    // Reconnect while TeamHub STILL places agent-reviewer on computer-local,
    // but the initial runner.hello omits codex from its runtime diagnostics
    // (e.g. startup discovery split before backfill completes).
    const baseHello = hello(
      [readyRunner("agent-reviewer", 1)],
      [
        {
          protocol_version: start.protocol_version,
          host_access: start.host_access,
          tenant_id: start.tenant_id,
          registration_id: start.registration_id,
          assignment_revision: start.assignment_revision,
          runner_id: start.runner_id,
          execution_context_key: start.execution_context_key,
          runtime_instance_id: start.runtime_instance_id,
          context_view_ref: start.context_view_ref,
          agent_id: start.agent_id,
          operation_id: start.operation_id,
          connection_epoch: start.connection_epoch,
          runner_revision: start.runner_revision,
          generation: start.generation,
          execution_lease_id: start.execution_lease_id,
          workspace_grant_id: start.workspace_grant_id,
          runtime_type: start.runtime_type,
          kind: "run.start",
          last_emitted_seq: 0,
          last_acked_seq: 0,
        },
      ],
    );
    const returning = new RecordingPeer();
    const reconnected = await gateway.acceptConnection(
      principal(),
      {
        ...baseHello,
        runtimes: ["claude"],
        runtime_diagnostics: runtimeDiagnostics({ ready: ["claude"] }),
      },
      returning,
    );

    // Must NOT remove the assigned Runner or abandon the Operation as agent_moved.
    expect(
      returning.sent.some((frame) => frame.type === "agent_runner.remove"),
    ).toBe(false);
    expect(
      returning.sent.some(
        (frame) =>
          frame.type === "cancel" &&
          frame.target === "operation" &&
          frame.operation_id === start.operation_id,
      ),
    ).toBe(false);
    expect(settledError).toBeUndefined();

    // The retained Operation can complete normally on the reconnected Daemon.
    const identity = {
      protocol_version: start.protocol_version,
      host_access: start.host_access,
      tenant_id: start.tenant_id,
      registration_id: start.registration_id,
      assignment_revision: start.assignment_revision,
      runner_id: start.runner_id,
      execution_context_key: start.execution_context_key,
      runtime_instance_id: start.runtime_instance_id,
      context_view_ref: start.context_view_ref,
      agent_id: start.agent_id,
      operation_id: start.operation_id,
      connection_epoch: start.connection_epoch,
      runner_revision: start.runner_revision,
      generation: start.generation,
      execution_lease_id: start.execution_lease_id,
      workspace_grant_id: start.workspace_grant_id,
      runtime_type: start.runtime_type,
    };
    await reconnected.receive({
      ...identity,
      type: "operation.accepted",
      command_id: start.command_id,
      runner_pid: 100,
      seq: 1,
    });
    await reconnected.receive({
      ...identity,
      type: "operation.completed",
      seq: 2,
      result: {
        type: "run",
        final_response: "survived reconnect",
        session: { thread_id: "thread-1" },
      },
    } as unknown as DaemonToAgentEnvelope);
    await expect(operation.result).resolves.toMatchObject({
      type: "run",
      final_response: "survived reconnect",
    });
    await outcome;
    reconnected.disconnect();
  });

  it("classifies an interrupted Operation as host_restart instead of agent_moved when TeamHub still places the Agent on the reconnecting Computer before its model catalog finishes loading", async () => {
    const gateway = createTestRunnerGateway({
      heartbeatIntervalMs: 1_000,
      operationCancelTimeoutMs: 60_000,
    });
    const dynamicModel = "gpt-dynamic-update-test";
    placeAgent(
      gateway,
      placement({ runtime: { type: "codex", model: dynamicModel } }),
    );
    const fullGreeting = hello();
    fullGreeting.runtime_diagnostics = fullGreeting.runtime_diagnostics.map(
      (diagnostic) =>
        diagnostic.type === "codex"
          ? {
              ...diagnostic,
              models: [
                ...(diagnostic.models ?? []),
                {
                  id: dynamicModel,
                  label: "Dynamic Update Model",
                  is_default: false,
                  allowed_reasoning_effort: [],
                },
              ],
            }
          : diagnostic,
    ) as RunnerHello["runtime_diagnostics"];

    const peer = new RecordingPeer();
    const connection = await gateway.acceptConnection(
      principal(),
      fullGreeting,
      peer,
    );
    await acknowledgeReady(
      connection,
      requireCommand(peer, "agent_runner.ensure"),
    );

    const operation = await gateway.startOperation(
      operationTarget({ runtime: { type: "codex", model: dynamicModel } }),
    );
    const result = operation.result.catch((error: unknown) => error);
    const events: string[] = [];
    const consuming = (async () => {
      for await (const event of operation.events) events.push(event.type);
    })();

    // Host/Daemon restarts for a desktop update: old connection drops and new
    // Daemon reconnects with empty active_operations and an initial hello whose
    // model discovery has not yet reported the dynamic model.
    connection.disconnect();
    const reconnectingGreeting = hello();
    reconnectingGreeting.runtime_diagnostics =
      reconnectingGreeting.runtime_diagnostics.map((diagnostic) =>
        diagnostic.type === "codex"
          ? { ...diagnostic, models: [] }
          : diagnostic,
      ) as RunnerHello["runtime_diagnostics"];
    const returning = new RecordingPeer();
    const reconnected = await gateway.acceptConnection(
      principal(),
      reconnectingGreeting,
      returning,
    );

    // Must NOT misclassify as agent_moved ("The Agent no longer runs on this Computer").
    await expect(result).resolves.toMatchObject({
      code: "host_restart",
      retryable: false,
    });
    expect(commands(returning, "agent_runner.remove")).toHaveLength(0);
    await consuming;
    expect(events).toEqual([]);

    // Once post-welcome runtime_diagnostics delivers the dynamic model catalog,
    // the tracked raw placement automatically reconciles its Agent Runner.
    await reconnected.receive({
      type: "runner.runtime_diagnostics",
      protocol_version: "2",
      runner_id: "computer-local",
      revision: 1,
      sent_at: "2026-07-30T00:00:15.000Z",
      runtime_diagnostics: fullGreeting.runtime_diagnostics,
    });
    const ensuredAfterCatalog = requireCommand(
      returning,
      "agent_runner.ensure",
    );
    expect(ensuredAfterCatalog.agent_id).toBe("agent-reviewer");
    expect(ensuredAfterCatalog.runtime).toEqual({
      type: "codex",
      model: dynamicModel,
    });
    reconnected.disconnect();
  });

  it("defers host_restart for active DSH operations across mixed-environment reconnect until post-welcome diagnostics sync", async () => {
    const gateway = createTestRunnerGateway({
      heartbeatIntervalMs: 1_000,
      operationCancelTimeoutMs: 60_000,
      postWelcomeDshSyncTimeoutMs: 5_000,
    });
    const dshModel = "deepseek-official/deepseek-chat";
    placeAgent(
      gateway,
      placement({
        agentId: "agent-dsh",
        runtime: { type: "dsh", model: dshModel },
      }),
    );
    const fullDiagnostics = [
      ...runtimeDiagnostics({ ready: ["codex"] }),
      {
        type: "dsh" as const,
        status: "ready" as const,
        protocol: "acp" as const,
        version: "0.3.0-rc.4",
        checked_at: "2026-07-30T00:00:00.000Z",
        models: [
          {
            id: dshModel,
            label: "DeepSeek Chat",
            is_default: true,
            allowed_reasoning_effort: ["low", "high"],
          },
        ],
      },
    ] as RunnerHello["runtime_diagnostics"];

    const makeLegacyHello = (): RunnerHello => ({
      ...hello(),
      runtimes: ["codex"],
      runtime_diagnostics: runtimeDiagnostics({ ready: ["codex"] }),
    });

    // Initial connection: Daemon starts with legacy-filtered hello (codex only),
    // receives welcome(dsh_runtime), and publishes full diagnostics with dsh.
    const peer1 = new RecordingPeer();
    const conn1 = await gateway.acceptConnection(
      principal(),
      makeLegacyHello(),
      peer1,
    );
    await conn1.receive({
      type: "runner.runtime_diagnostics",
      protocol_version: "2",
      runner_id: "computer-local",
      revision: 1,
      sent_at: "2026-07-30T00:00:01.000Z",
      runtime_diagnostics: fullDiagnostics,
    });
    const ensured = requireCommand(peer1, "agent_runner.ensure");
    expect(ensured.agent_id).toBe("agent-dsh");
    await acknowledgeReady(conn1, ensured);

    // Start an active DSH operation and accept it on the Daemon.
    const operation = await gateway.startOperation(
      operationTarget({
        agentId: "agent-dsh",
        runtime: { type: "dsh", model: dshModel },
      }),
    );
    const started = peer1.sent.find(
      (
        frame,
      ): frame is Extract<AgentToDaemonEnvelope, { type: "operation.start" }> =>
        frame.type === "operation.start",
    );
    if (!started) throw new Error("Expected operation.start");
    const opIdentity = {
      protocol_version: started.protocol_version,
      host_access: started.host_access,
      tenant_id: started.tenant_id,
      registration_id: started.registration_id,
      assignment_revision: started.assignment_revision,
      runner_id: started.runner_id,
      execution_context_key: started.execution_context_key,
      runtime_instance_id: started.runtime_instance_id,
      context_view_ref: started.context_view_ref,
      agent_id: started.agent_id,
      operation_id: started.operation_id,
      connection_epoch: started.connection_epoch,
      runner_revision: started.runner_revision,
      generation: started.generation,
      execution_lease_id: started.execution_lease_id,
      workspace_grant_id: started.workspace_grant_id,
      runtime_type: started.runtime_type,
    };
    await conn1.receive({
      ...opIdentity,
      type: "operation.accepted",
      command_id: started.command_id,
      runner_pid: 100,
      seq: 1,
    });

    let settled = false;
    const outcome = operation.result.then(
      (res) => {
        settled = true;
        return { ok: true as const, res };
      },
      (err: unknown) => {
        settled = true;
        return { ok: false as const, err };
      },
    );

    // Network flap: Daemon reconnects with mixed-env runner.hello that withholds
    // DSH catalog, DSH agent_runner, and DSH active_operation until welcome!
    conn1.disconnect();
    const peer2 = new RecordingPeer();
    const conn2 = await gateway.acceptConnection(
      principal(),
      makeLegacyHello(),
      peer2,
    );

    // Operation MUST NOT be prematurely abandoned as host_restart before post-welcome sync!
    await flushEventLoopTurns();
    expect(settled).toBe(false);
    expect(
      peer2.sent.some(
        (frame) =>
          frame.type === "cancel" &&
          frame.target === "operation" &&
          frame.operation_id === started.operation_id,
      ),
    ).toBe(false);

    // Daemon sends post-welcome diagnostics sync carrying DSH catalog, active op, and agent_runner.
    await conn2.receive({
      type: "runner.runtime_diagnostics",
      protocol_version: "2",
      runner_id: "computer-local",
      revision: 2,
      sent_at: "2026-07-30T00:00:05.000Z",
      runtime_diagnostics: fullDiagnostics,
      active_operations: [
        {
          protocol_version: started.protocol_version,
          host_access: started.host_access,
          tenant_id: started.tenant_id,
          registration_id: started.registration_id,
          assignment_revision: started.assignment_revision,
          runner_id: started.runner_id,
          execution_context_key: started.execution_context_key,
          runtime_instance_id: started.runtime_instance_id,
          context_view_ref: started.context_view_ref,
          agent_id: started.agent_id,
          operation_id: started.operation_id,
          connection_epoch: started.connection_epoch,
          runner_revision: started.runner_revision,
          generation: started.generation,
          execution_lease_id: started.execution_lease_id,
          workspace_grant_id: started.workspace_grant_id,
          runtime_type: "dsh",
          kind: "run.start",
          last_emitted_seq: 1,
          last_acked_seq: 1,
        },
      ],
      agent_runners: [
        {
          runner_id: ensured.runner_id,
          tenant_id: ensured.tenant_id,
          agent_id: ensured.agent_id,
          runner_revision: ensured.runner_revision,
          registration_id: ensured.registration_id,
          assignment_revision: ensured.assignment_revision,
          workspace_grant_id: ensured.workspace_grant_id,
          runtime: ensured.runtime,
          state: "ready",
          runner_pid: 100,
        },
      ],
    });

    // Existing ready DSH runner snapshot was adopted seamlessly without redundant ensure/remove.
    expect(commands(peer2, "agent_runner.ensure")).toHaveLength(0);
    expect(commands(peer2, "agent_runner.remove")).toHaveLength(0);
    expect(settled).toBe(false);

    // Replayed terminal completion resolves the original live DSH operation.
    await conn2.receive({
      ...opIdentity,
      type: "operation.completed",
      seq: 2,
      result: {
        type: "run",
        final_response: "survived mixed dsh reconnect",
        session: { threadId: "dsh-thread-1" },
      },
    } as unknown as DaemonToAgentEnvelope);
    await expect(outcome).resolves.toMatchObject({
      ok: true,
      res: { type: "run", final_response: "survived mixed dsh reconnect" },
    });
    conn2.disconnect();
  });

  it("disconnects cleanly on post-welcome DSH sync timeout without abandoning or ACK-dropping a backlogged offline completion (P1-D)", async () => {
    const gateway = createTestRunnerGateway({
      heartbeatIntervalMs: 1_000,
      operationCancelTimeoutMs: 60_000,
      postWelcomeDshSyncTimeoutMs: 30,
    });
    const dshModel = "deepseek-official/deepseek-chat";
    placeAgent(
      gateway,
      placement({
        agentId: "agent-dsh-timeout",
        runtime: { type: "dsh", model: dshModel },
      }),
    );
    const fullDiagnostics = [
      ...runtimeDiagnostics({ ready: ["codex"] }),
      {
        type: "dsh" as const,
        status: "ready" as const,
        protocol: "acp" as const,
        version: "0.3.0-rc.4",
        checked_at: "2026-07-30T00:00:00.000Z",
        models: [
          {
            id: dshModel,
            label: "DeepSeek Chat",
            is_default: true,
            allowed_reasoning_effort: [],
          },
        ],
      },
    ] as RunnerHello["runtime_diagnostics"];
    const makeLegacyHello = (): RunnerHello => ({
      ...hello(),
      runtimes: ["codex"],
      runtime_diagnostics: runtimeDiagnostics({ ready: ["codex"] }),
    });

    const peer1 = new RecordingPeer();
    const conn1 = await gateway.acceptConnection(
      principal(),
      makeLegacyHello(),
      peer1,
    );
    await conn1.receive({
      type: "runner.runtime_diagnostics",
      protocol_version: "2",
      runner_id: "computer-local",
      revision: 1,
      sent_at: "2026-07-30T00:00:01.000Z",
      runtime_diagnostics: fullDiagnostics,
    });
    await acknowledgeReady(conn1, requireCommand(peer1, "agent_runner.ensure"));

    const operation = await gateway.startOperation(
      operationTarget({
        agentId: "agent-dsh-timeout",
        runtime: { type: "dsh", model: dshModel },
      }),
    );
    const started = peer1.sent.find(
      (
        frame,
      ): frame is Extract<AgentToDaemonEnvelope, { type: "operation.start" }> =>
        frame.type === "operation.start",
    );
    if (!started) throw new Error("Expected operation.start");
    const opIdentity = {
      protocol_version: started.protocol_version,
      host_access: started.host_access,
      tenant_id: started.tenant_id,
      registration_id: started.registration_id,
      assignment_revision: started.assignment_revision,
      runner_id: started.runner_id,
      execution_context_key: started.execution_context_key,
      runtime_instance_id: started.runtime_instance_id,
      context_view_ref: started.context_view_ref,
      agent_id: started.agent_id,
      operation_id: started.operation_id,
      connection_epoch: started.connection_epoch,
      runner_revision: started.runner_revision,
      generation: started.generation,
      execution_lease_id: started.execution_lease_id,
      workspace_grant_id: started.workspace_grant_id,
      runtime_type: started.runtime_type,
    };
    await conn1.receive({
      ...opIdentity,
      type: "operation.accepted",
      command_id: started.command_id,
      runner_pid: 100,
      seq: 1,
    });
    let settled = false;
    const outcome = operation.result.then(
      (res) => {
        settled = true;
        return { ok: true as const, res };
      },
      (err: unknown) => {
        settled = true;
        return { ok: false as const, err };
      },
    );

    // Reconnect while the serial queue is backed up past postWelcomeDshSyncTimeoutMs
    // (simulating an 11s backlog exceeding the 10s barrier timeout).
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    conn1.disconnect();
    const peer2 = new RecordingPeer();
    const conn2 = await gateway.acceptConnection(
      principal(),
      makeLegacyHello(),
      peer2,
    );

    await vi.advanceTimersByTimeAsync(29);
    await flushEventLoopTurns();
    expect(peer2.closed).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(peer2.closed).toHaveLength(1);
    // Timeout MUST close & disconnect cleanly without retiring the pending DSH
    // operation as host_restart and without sending operation.cancel.
    expect(peer2.closed[0]?.code).toBe(1012);
    expect(settled).toBe(false);
    expect(
      peer2.sent.some(
        (frame) =>
          frame.type === "cancel" &&
          frame.target === "operation" &&
          frame.operation_id === started.operation_id,
      ),
    ).toBe(false);

    // Any late backlogged operation.completed arriving on timed-out conn2 MUST NOT
    // be ACK-dropped; receive rejects because conn2 is already closed.
    await expect(
      conn2.receive({
        ...opIdentity,
        type: "operation.completed",
        seq: 2,
        result: {
          type: "run",
          final_response: "recovered after barrier timeout",
          session: { threadId: "dsh-backlog-thread" },
        },
      } as unknown as DaemonToAgentEnvelope),
    ).rejects.toThrow();
    expect(peer2.sent.some((frame) => frame.type === "operation.ack")).toBe(
      false,
    );
    expect(settled).toBe(false);

    // Daemon reconnects cleanly on conn3 and replays the retained terminal before barrier.
    const peer3 = new RecordingPeer();
    const conn3 = await gateway.acceptConnection(
      principal(),
      makeLegacyHello(),
      peer3,
    );
    await conn3.receive({
      ...opIdentity,
      type: "operation.completed",
      seq: 2,
      result: {
        type: "run",
        final_response: "recovered after barrier timeout",
        session: { threadId: "dsh-backlog-thread" },
      },
    } as unknown as DaemonToAgentEnvelope);
    await expect(outcome).resolves.toMatchObject({
      ok: true,
      res: { type: "run", final_response: "recovered after barrier timeout" },
    });
    conn3.disconnect();
  });

  it("cancels the post-welcome DSH sync timer before awaiting touch so a slow touch exceeding the timeout never triggers a 1012 disconnect", async () => {
    const gateway = createTestRunnerGateway({
      heartbeatIntervalMs: 1_000,
      operationCancelTimeoutMs: 60_000,
      postWelcomeDshSyncTimeoutMs: 30,
    });
    const dshModel = "deepseek-official/deepseek-chat";
    placeAgent(
      gateway,
      placement({
        agentId: "agent-dsh-slow-touch",
        runtime: { type: "dsh", model: dshModel },
      }),
    );
    const fullDiagnostics = [
      ...runtimeDiagnostics({ ready: ["codex"] }),
      {
        type: "dsh" as const,
        status: "ready" as const,
        protocol: "acp" as const,
        version: "0.3.0-rc.4",
        checked_at: "2026-07-30T00:00:00.000Z",
        models: [
          {
            id: dshModel,
            label: "DeepSeek Chat",
            is_default: true,
            allowed_reasoning_effort: [],
          },
        ],
      },
    ] as RunnerHello["runtime_diagnostics"];
    const makeLegacyHello = (): RunnerHello => ({
      ...hello(),
      runtimes: ["codex"],
      runtime_diagnostics: runtimeDiagnostics({ ready: ["codex"] }),
    });

    const peer1 = new RecordingPeer();
    const conn1 = await gateway.acceptConnection(
      principal(),
      makeLegacyHello(),
      peer1,
    );
    await conn1.receive({
      type: "runner.runtime_diagnostics",
      protocol_version: "2",
      runner_id: "computer-local",
      revision: 1,
      sent_at: "2026-07-30T00:00:01.000Z",
      runtime_diagnostics: fullDiagnostics,
    });
    const ensured = requireCommand(peer1, "agent_runner.ensure");
    await acknowledgeReady(conn1, ensured);

    const operation = await gateway.startOperation(
      operationTarget({
        agentId: "agent-dsh-slow-touch",
        runtime: { type: "dsh", model: dshModel },
      }),
    );
    const started = peer1.sent.find(
      (
        frame,
      ): frame is Extract<AgentToDaemonEnvelope, { type: "operation.start" }> =>
        frame.type === "operation.start",
    );
    if (!started) throw new Error("Expected operation.start");
    const opIdentity = {
      protocol_version: started.protocol_version,
      host_access: started.host_access,
      tenant_id: started.tenant_id,
      registration_id: started.registration_id,
      assignment_revision: started.assignment_revision,
      runner_id: started.runner_id,
      execution_context_key: started.execution_context_key,
      runtime_instance_id: started.runtime_instance_id,
      context_view_ref: started.context_view_ref,
      agent_id: started.agent_id,
      operation_id: started.operation_id,
      connection_epoch: started.connection_epoch,
      runner_revision: started.runner_revision,
      generation: started.generation,
      execution_lease_id: started.execution_lease_id,
      workspace_grant_id: started.workspace_grant_id,
      runtime_type: started.runtime_type,
    };
    await conn1.receive({
      ...opIdentity,
      type: "operation.accepted",
      command_id: started.command_id,
      runner_pid: 100,
      seq: 1,
    });
    const outcome = operation.result.then(
      (res) => ({ ok: true as const, res }),
      (err: unknown) => ({ ok: false as const, err }),
    );

    // Reconnect with a slow computerRegistry.touch (> 30ms postWelcomeDshSyncTimeoutMs).
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    conn1.disconnect();
    const registry = testRegistryOf(gateway);
    const originalTouch = registry.touch.bind(registry);
    let slowTouchIntercepted = false;
    let markTouchStarted!: () => void;
    const touchStarted = new Promise<void>((resolve) => {
      markTouchStarted = resolve;
    });
    let releaseTouch!: () => void;
    const touchGate = new Promise<void>((resolve) => {
      releaseTouch = resolve;
    });
    registry.touch = async (computerId, update) => {
      if (
        !slowTouchIntercepted &&
        update.runtimeDiagnostics?.some((d) => d.type === "dsh")
      ) {
        slowTouchIntercepted = true;
        markTouchStarted();
        await touchGate;
      }
      return originalTouch(computerId, update);
    };

    const peer2 = new RecordingPeer();
    const conn2 = await gateway.acceptConnection(
      principal(),
      makeLegacyHello(),
      peer2,
    );

    // Valid post-welcome barrier arrives immediately, while touch() takes 80ms (> 30ms).
    const receivePromise = conn2.receive({
      type: "runner.runtime_diagnostics",
      protocol_version: "2",
      runner_id: "computer-local",
      revision: 1,
      sent_at: "2026-07-30T00:00:05.000Z",
      runtime_diagnostics: fullDiagnostics,
      active_operations: [
        {
          ...opIdentity,
          kind: "run.start",
          last_emitted_seq: 1,
          last_acked_seq: 1,
        },
      ],
      agent_runners: [
        {
          runner_id: ensured.runner_id,
          tenant_id: ensured.tenant_id,
          agent_id: ensured.agent_id,
          runner_revision: ensured.runner_revision,
          registration_id: ensured.registration_id,
          assignment_revision: ensured.assignment_revision,
          workspace_grant_id: ensured.workspace_grant_id,
          runtime: ensured.runtime,
          state: "ready",
          runner_pid: 100,
        },
      ],
    });
    await touchStarted;
    await vi.advanceTimersByTimeAsync(80);
    await flushEventLoopTurns();
    // Timer was cleared synchronously before awaiting touch(), so no 1012 disconnect fires.
    expect(peer2.closed).toHaveLength(0);
    releaseTouch();
    await receivePromise;
    expect(slowTouchIntercepted).toBe(true);
    await vi.advanceTimersByTimeAsync(40);
    await flushEventLoopTurns();
    expect(peer2.closed).toHaveLength(0);

    // Deferred reconciliation completed cleanly and the live connection still completes the operation.
    await conn2.receive({
      ...opIdentity,
      type: "operation.completed",
      seq: 2,
      result: {
        type: "run",
        final_response: "survived slow touch after barrier",
        session: { threadId: "dsh-slow-touch-thread" },
      },
    } as unknown as DaemonToAgentEnvelope);
    await expect(outcome).resolves.toMatchObject({
      ok: true,
      res: { type: "run", final_response: "survived slow touch after barrier" },
    });
    conn2.disconnect();
  });

  it("classifies a lost DSH operation as host_restart when an explicit post-welcome diagnostics barrier omits it", async () => {
    const gateway = createTestRunnerGateway({
      heartbeatIntervalMs: 1_000,
      operationCancelTimeoutMs: 60_000,
      postWelcomeDshSyncTimeoutMs: 5_000,
    });
    const dshModel = "deepseek-official/deepseek-chat";
    placeAgent(
      gateway,
      placement({
        agentId: "agent-dsh-orphan-barrier",
        runtime: { type: "dsh", model: dshModel },
      }),
    );
    const fullDiagnostics = [
      ...runtimeDiagnostics({ ready: ["codex"] }),
      {
        type: "dsh" as const,
        status: "ready" as const,
        protocol: "acp" as const,
        version: "0.3.0-rc.4",
        checked_at: "2026-07-30T00:00:00.000Z",
        models: [
          {
            id: dshModel,
            label: "DeepSeek Chat",
            is_default: true,
            allowed_reasoning_effort: [],
          },
        ],
      },
    ] as RunnerHello["runtime_diagnostics"];
    const makeLegacyHello = (): RunnerHello => ({
      ...hello(),
      runtimes: ["codex"],
      runtime_diagnostics: runtimeDiagnostics({ ready: ["codex"] }),
    });

    const peer1 = new RecordingPeer();
    const conn1 = await gateway.acceptConnection(
      principal(),
      makeLegacyHello(),
      peer1,
    );
    await conn1.receive({
      type: "runner.runtime_diagnostics",
      protocol_version: "2",
      runner_id: "computer-local",
      revision: 1,
      sent_at: "2026-07-30T00:00:01.000Z",
      runtime_diagnostics: fullDiagnostics,
    });
    await acknowledgeReady(conn1, requireCommand(peer1, "agent_runner.ensure"));

    const operation = await gateway.startOperation(
      operationTarget({
        agentId: "agent-dsh-orphan-barrier",
        runtime: { type: "dsh", model: dshModel },
      }),
    );
    const started = peer1.sent.find(
      (
        frame,
      ): frame is Extract<AgentToDaemonEnvelope, { type: "operation.start" }> =>
        frame.type === "operation.start",
    );
    if (!started) throw new Error("Expected operation.start");
    await conn1.receive({
      protocol_version: started.protocol_version,
      host_access: started.host_access,
      tenant_id: started.tenant_id,
      registration_id: started.registration_id,
      assignment_revision: started.assignment_revision,
      runner_id: started.runner_id,
      execution_context_key: started.execution_context_key,
      runtime_instance_id: started.runtime_instance_id,
      context_view_ref: started.context_view_ref,
      agent_id: started.agent_id,
      operation_id: started.operation_id,
      connection_epoch: started.connection_epoch,
      runner_revision: started.runner_revision,
      generation: started.generation,
      execution_lease_id: started.execution_lease_id,
      workspace_grant_id: started.workspace_grant_id,
      runtime_type: started.runtime_type,
      type: "operation.accepted",
      command_id: started.command_id,
      runner_pid: 100,
      seq: 1,
    });
    let settled = false;
    const outcome = operation.result.then(
      (res) => {
        settled = true;
        return { ok: true as const, res };
      },
      (err: unknown) => {
        settled = true;
        return { ok: false as const, err };
      },
    );

    // Daemon restarted, losing the in-flight DSH operation and reconnecting before
    // the DSH model catalog finishes loading.
    conn1.disconnect();
    const peer2 = new RecordingPeer();
    const conn2 = await gateway.acceptConnection(
      principal(),
      makeLegacyHello(),
      peer2,
    );
    await flushEventLoopTurns();
    expect(settled).toBe(false);

    // Explicit post-welcome diagnostics barrier arrives omitting the lost DSH
    // operation (active_operations: []) with an empty DSH model catalog.
    await conn2.receive({
      type: "runner.runtime_diagnostics",
      protocol_version: "2",
      runner_id: "computer-local",
      revision: 1,
      sent_at: "2026-07-30T00:00:05.000Z",
      runtime_diagnostics: [
        ...runtimeDiagnostics({ ready: ["codex"] }),
        {
          type: "dsh" as const,
          status: "ready" as const,
          protocol: "acp" as const,
          version: "0.3.0-rc.4",
          checked_at: "2026-07-30T00:00:05.000Z",
          models: [],
        },
      ] as RunnerHello["runtime_diagnostics"],
      active_operations: [],
      agent_runners: [],
    });

    await expect(outcome).resolves.toMatchObject({
      ok: false,
      err: expect.objectContaining({
        code: "host_restart",
        retryable: false,
      }),
    });
    expect(peer2.closed).toHaveLength(0);
    expect(commands(peer2, "agent_runner.remove")).toHaveLength(0);
    conn2.disconnect();
  });

  it("records post-welcome agent_runners revision floors before awaiting touch so concurrent cold-start ensure never emits stale rev 1 (P1-C)", async () => {
    const gateway = createTestRunnerGateway({
      heartbeatIntervalMs: 1_000,
      operationCancelTimeoutMs: 60_000,
    });
    const dshModel = "deepseek-official/deepseek-chat";
    const regId = testRegistrationId("dsh");
    placeAgent(
      gateway,
      placement({
        agentId: "agent-dsh-cold-adopt",
        runtime: {
          type: "dsh",
          model: dshModel,
          reasoning_effort: "low",
        },
      }),
    );
    placeAgent(
      gateway,
      placement({
        agentId: "agent-dsh-cold-bump",
        runtime: {
          type: "dsh",
          model: dshModel,
          reasoning_effort: "high",
        },
      }),
    );

    const registry = testRegistryOf(gateway);
    const originalTouch = registry.touch.bind(registry);
    let touchStarted!: () => void;
    const touchPaused = new Promise<void>((resolve) => {
      touchStarted = resolve;
    });
    let releaseTouch!: () => void;
    const touchGate = new Promise<void>((resolve) => {
      releaseTouch = resolve;
    });
    let intercepted = false;
    registry.touch = async (computerId, update) => {
      if (
        !intercepted &&
        update.runtimeDiagnostics?.some((d) => d.type === "dsh")
      ) {
        intercepted = true;
        touchStarted();
        await touchGate;
      }
      return originalTouch(computerId, update);
    };

    const peer = new RecordingPeer();
    const conn = await gateway.acceptConnection(
      principal(),
      {
        ...hello(),
        runtimes: ["codex"],
        runtime_diagnostics: runtimeDiagnostics({ ready: ["codex"] }),
      },
      peer,
    );

    const dshDiagnostics = [
      ...runtimeDiagnostics({ ready: ["codex"] }),
      {
        type: "dsh" as const,
        status: "ready" as const,
        protocol: "acp" as const,
        version: "0.3.0-rc.4",
        checked_at: "2026-07-30T00:00:05.000Z",
        models: [
          {
            id: dshModel,
            label: "DeepSeek Chat",
            is_default: true,
            allowed_reasoning_effort: ["low", "high"],
          },
        ],
      },
    ] as RunnerHello["runtime_diagnostics"];

    // Start post-welcome diagnostics receive carrying DSH rev=7 runners; it
    // pauses inside await computerRegistry.touch() BEFORE refreshComputerPlacements.
    const receivePromise = conn.receive({
      type: "runner.runtime_diagnostics",
      protocol_version: "2",
      runner_id: "computer-local",
      revision: 1,
      sent_at: "2026-07-30T00:00:05.000Z",
      runtime_diagnostics: dshDiagnostics,
      agent_runners: [
        {
          runner_id: "computer-local",
          tenant_id: "tenant-acme",
          agent_id: "agent-dsh-cold-adopt",
          runner_revision: 7,
          registration_id: regId,
          assignment_revision: 1,
          workspace_grant_id: "grant-repo",
          runtime: { type: "dsh", model: dshModel, reasoning_effort: "low" },
          state: "ready",
          runner_pid: 301,
        },
        {
          runner_id: "computer-local",
          tenant_id: "tenant-acme",
          agent_id: "agent-dsh-cold-bump",
          runner_revision: 7,
          registration_id: regId,
          assignment_revision: 1,
          workspace_grant_id: "grant-repo",
          runtime: { type: "dsh", model: dshModel, reasoning_effort: "low" },
          state: "ready",
          runner_pid: 302,
        },
      ],
    });
    await touchPaused;

    // The concurrent ensure must not emit a stale rev=1 command while the
    // post-welcome diagnostics touch and DSH reconciliation are suspended.
    const adoptedPromise = gateway.ensureReadyLocalAgentRunner({
      agentId: "agent-dsh-cold-adopt",
      modelId: dshModel,
      reasoningEffort: "low",
      placement: {
        type: "local",
        tenantId: "tenant-acme",
        ownerActorId: "actor-alice",
        computerId: "computer-local",
        runtimeType: "dsh",
        workspaceGrantId: "grant-repo",
        assignmentRevision: 1,
      },
    });
    await flushEventLoopTurns();
    expect(
      commands(peer, "agent_runner.ensure").filter(
        (cmd) => cmd.agent_id === "agent-dsh-cold-adopt",
      ),
    ).toHaveLength(0);
    // The DSH barrier intentionally keeps the handshake waiter suspended until
    // deferred placement reconciliation has completed.
    releaseTouch();
    await receivePromise;
    const adoptedRev = await adoptedPromise;
    expect(adoptedRev).toBe(7);
    expect(
      commands(peer, "agent_runner.ensure").filter(
        (cmd) => cmd.agent_id === "agent-dsh-cold-adopt",
      ),
    ).toHaveLength(0);

    const bumpReadyPromise = gateway.ensureReadyLocalAgentRunner({
      agentId: "agent-dsh-cold-bump",
      modelId: dshModel,
      reasoningEffort: "high",
      placement: {
        type: "local",
        tenantId: "tenant-acme",
        ownerActorId: "actor-alice",
        computerId: "computer-local",
        runtimeType: "dsh",
        workspaceGrantId: "grant-repo",
        assignmentRevision: 1,
      },
    });
    await vi.waitFor(() =>
      expect(
        commands(peer, "agent_runner.ensure").some(
          (cmd) => cmd.agent_id === "agent-dsh-cold-bump",
        ),
      ).toBe(true),
    );
    const bumpCmd = commands(peer, "agent_runner.ensure").find(
      (cmd) => cmd.agent_id === "agent-dsh-cold-bump",
    )!;
    expect(bumpCmd.runner_revision).toBe(8);

    // Confirm ready; no stale rev=1 or duplicate rev=9 ensure is sent.
    await acknowledgeReady(conn, bumpCmd);
    await expect(bumpReadyPromise).resolves.toBe(8);
    expect(
      commands(peer, "agent_runner.ensure").filter(
        (cmd) => cmd.agent_id === "agent-dsh-cold-bump",
      ),
    ).toHaveLength(1);
    conn.disconnect();

    // Unit check: AgentRunnerDesiredState.adoptOrEnsure must never early-return
    // an older rev=1 record when a higher rev=7 snapshot/floor arrives.
    const desired = new AgentRunnerDesiredState();
    const p = placement({
      agentId: "agent-floor-guard",
      runtime: { type: "dsh", model: dshModel },
    });
    const first = desired.ensure(p);
    expect(first.record.runnerRevision).toBe(1);
    const adopted = desired.adoptOrEnsure(p, {
      runner_id: p.computerId,
      tenant_id: p.tenantId,
      agent_id: p.agentId,
      runner_revision: 7,
      registration_id: p.registrationId,
      assignment_revision: p.assignmentRevision,
      workspace_grant_id: p.workspaceGrantId,
      runtime: p.runtime,
      state: "ready",
      runner_pid: 400,
    });
    expect(adopted.adopted).toBe(true);
    expect(adopted.record.runnerRevision).toBe(7);
    expect(adopted.record.observedMode).toBe("ready");
  });

  it("preserves reported runner_revision floor when initial catalog lacks the target model so later backfill adopts rev 7 or ensures rev 8 instead of stale rev 1 (P1-C)", async () => {
    const gateway = createTestRunnerGateway({
      heartbeatIntervalMs: 1_000,
      operationCancelTimeoutMs: 60_000,
    });
    const dynamicModel = "gpt-dynamic-rev7";
    const regId = testRegistrationId("codex");
    placeAgent(
      gateway,
      placement({
        agentId: "agent-adopt-rev7",
        runtime: { type: "codex", model: dynamicModel },
      }),
    );
    placeAgent(
      gateway,
      placement({
        agentId: "agent-bump-rev8",
        runtime: {
          type: "codex",
          model: dynamicModel,
          reasoning_effort: "high",
        },
      }),
    );

    const reportedRunners: RunnerHello["agent_runners"] = [
      {
        runner_id: "computer-local",
        tenant_id: "tenant-acme",
        agent_id: "agent-adopt-rev7",
        runner_revision: 7,
        registration_id: regId,
        assignment_revision: 1,
        workspace_grant_id: "grant-repo",
        runtime: {
          type: "codex",
          model: dynamicModel,
          reasoning_effort: "low",
        },
        state: "ready",
        runner_pid: 201,
      },
      {
        runner_id: "computer-local",
        tenant_id: "tenant-acme",
        agent_id: "agent-bump-rev8",
        runner_revision: 7,
        registration_id: regId,
        assignment_revision: 1,
        workspace_grant_id: "grant-repo",
        runtime: {
          type: "codex",
          model: dynamicModel,
          reasoning_effort: "low",
        },
        state: "ready",
        runner_pid: 202,
      },
    ];

    // Initial hello reports both Runners at runner_revision=7 while dynamicModel
    // has not yet appeared in runtime_diagnostics.
    const emptyCatalogHello: RunnerHello = {
      ...hello(reportedRunners),
      runtimes: ["codex"],
      runtime_diagnostics: runtimeDiagnostics({ ready: ["codex"] }).map((d) =>
        d.type === "codex" ? { ...d, models: [] } : d,
      ) as RunnerHello["runtime_diagnostics"],
    };

    const peer = new RecordingPeer();
    const conn = await gateway.acceptConnection(
      principal(),
      emptyCatalogHello,
      peer,
    );
    expect(commands(peer, "agent_runner.ensure")).toHaveLength(0);
    expect(commands(peer, "agent_runner.remove")).toHaveLength(0);

    // Later runtime_diagnostics delivers dynamicModel WITHOUT repeating agent_runners.
    const fullDiagnostics = runtimeDiagnostics({ ready: ["codex"] }).map((d) =>
      d.type === "codex"
        ? {
            ...d,
            models: [
              {
                id: dynamicModel,
                label: "Dynamic Rev7 Model",
                is_default: true,
                allowed_reasoning_effort: ["low", "high"],
              },
            ],
          }
        : d,
    ) as RunnerHello["runtime_diagnostics"];

    await conn.receive({
      type: "runner.runtime_diagnostics",
      protocol_version: "2",
      runner_id: "computer-local",
      revision: 1,
      sent_at: "2026-07-30T00:00:10.000Z",
      runtime_diagnostics: fullDiagnostics,
    });

    const ensures = commands(peer, "agent_runner.ensure");
    // Unchanged agent-adopt-rev7 is adopted directly at runner_revision=7 with no ensure.
    expect(
      ensures.filter((cmd) => cmd.agent_id === "agent-adopt-rev7"),
    ).toHaveLength(0);
    // Changed agent-bump-rev8 MUST advance to runner_revision=8 (> 7), NEVER stale 1.
    const bumpEnsure = ensures.find(
      (cmd) => cmd.agent_id === "agent-bump-rev8",
    );
    expect(bumpEnsure).toBeDefined();
    expect(bumpEnsure!.runner_revision).toBe(8);
    expect(bumpEnsure!.runtime).toEqual({
      type: "codex",
      model: dynamicModel,
      reasoning_effort: "high",
    });

    // Starting an operation on adopted agent-adopt-rev7 uses runner_revision=7 directly.
    await gateway.startOperation(
      operationTarget({
        agentId: "agent-adopt-rev7",
        runtime: { type: "codex", model: dynamicModel },
      }),
    );
    const opStart = peer.sent.find(
      (
        frame,
      ): frame is Extract<AgentToDaemonEnvelope, { type: "operation.start" }> =>
        frame.type === "operation.start",
    );
    expect(opStart?.runner_revision).toBe(7);
    conn.disconnect();
  });

  it("delivers real offline-completed DSH operation result replayed before post-welcome diagnostics barrier even when target model is absent from catalog (P1-D)", async () => {
    const gateway = createTestRunnerGateway({
      heartbeatIntervalMs: 1_000,
      operationCancelTimeoutMs: 60_000,
      postWelcomeDshSyncTimeoutMs: 5_000,
    });
    const dshModel = "deepseek-official/deepseek-chat";
    placeAgent(
      gateway,
      placement({
        agentId: "agent-dsh-offline",
        runtime: { type: "dsh", model: dshModel },
      }),
    );
    const fullDiagnostics = [
      ...runtimeDiagnostics({ ready: ["codex"] }),
      {
        type: "dsh" as const,
        status: "ready" as const,
        protocol: "acp" as const,
        version: "0.3.0-rc.4",
        checked_at: "2026-07-30T00:00:00.000Z",
        models: [
          {
            id: dshModel,
            label: "DeepSeek Chat",
            is_default: true,
            allowed_reasoning_effort: ["low", "high"],
          },
        ],
      },
    ] as RunnerHello["runtime_diagnostics"];
    const makeLegacyHello = (): RunnerHello => ({
      ...hello(),
      runtimes: ["codex"],
      runtime_diagnostics: runtimeDiagnostics({ ready: ["codex"] }),
    });

    const peer1 = new RecordingPeer();
    const conn1 = await gateway.acceptConnection(
      principal(),
      makeLegacyHello(),
      peer1,
    );
    await conn1.receive({
      type: "runner.runtime_diagnostics",
      protocol_version: "2",
      runner_id: "computer-local",
      revision: 1,
      sent_at: "2026-07-30T00:00:01.000Z",
      runtime_diagnostics: fullDiagnostics,
    });
    const ensured = requireCommand(peer1, "agent_runner.ensure");
    await acknowledgeReady(conn1, ensured);

    const operation = await gateway.startOperation(
      operationTarget({
        agentId: "agent-dsh-offline",
        runtime: { type: "dsh", model: dshModel },
      }),
    );
    const started = peer1.sent.find(
      (
        frame,
      ): frame is Extract<AgentToDaemonEnvelope, { type: "operation.start" }> =>
        frame.type === "operation.start",
    );
    if (!started) throw new Error("Expected operation.start");
    const opIdentity = {
      protocol_version: started.protocol_version,
      host_access: started.host_access,
      tenant_id: started.tenant_id,
      registration_id: started.registration_id,
      assignment_revision: started.assignment_revision,
      runner_id: started.runner_id,
      execution_context_key: started.execution_context_key,
      runtime_instance_id: started.runtime_instance_id,
      context_view_ref: started.context_view_ref,
      agent_id: started.agent_id,
      operation_id: started.operation_id,
      connection_epoch: started.connection_epoch,
      runner_revision: started.runner_revision,
      generation: started.generation,
      execution_lease_id: started.execution_lease_id,
      workspace_grant_id: started.workspace_grant_id,
      runtime_type: started.runtime_type,
    };
    await conn1.receive({
      ...opIdentity,
      type: "operation.accepted",
      command_id: started.command_id,
      runner_pid: 100,
      seq: 1,
    });

    // Disconnect; DSH operation completes on Daemon while offline.
    conn1.disconnect();
    const peer2 = new RecordingPeer();
    const conn2 = await gateway.acceptConnection(
      principal(),
      makeLegacyHello(),
      peer2,
    );

    // Daemon replays operation.completed FIRST before sending the post-welcome
    // runtime_diagnostics barrier (which even temporarily lacks dshModel and
    // omits the already-completed operation from active_operations).
    await conn2.receive({
      ...opIdentity,
      type: "operation.completed",
      seq: 2,
      result: {
        type: "run",
        final_response: "completed while offline",
        session: { threadId: "dsh-offline-thread" },
      },
    } as unknown as DaemonToAgentEnvelope);

    await conn2.receive({
      type: "runner.runtime_diagnostics",
      protocol_version: "2",
      runner_id: "computer-local",
      revision: 2,
      sent_at: "2026-07-30T00:00:06.000Z",
      runtime_diagnostics: [
        ...runtimeDiagnostics({ ready: ["codex"] }),
        {
          type: "dsh" as const,
          status: "ready" as const,
          protocol: "acp" as const,
          version: "0.3.0-rc.4",
          checked_at: "2026-07-30T00:00:06.000Z",
          models: [],
        },
      ] as RunnerHello["runtime_diagnostics"],
      active_operations: [],
    });

    await expect(operation.result).resolves.toMatchObject({
      type: "run",
      final_response: "completed while offline",
    });
    expect(
      peer2.sent.some(
        (frame) =>
          frame.type === "cancel" &&
          frame.target === "operation" &&
          frame.operation_id === started.operation_id,
      ),
    ).toBe(false);
    conn2.disconnect();
  });
});

describe("RunnerGateway provider prepare", () => {
  const prepareTarget = {
    tenantId: "tenant-acme",
    ownerActorId: "actor-alice",
    runnerId: "computer-local",
    agentId: "agent-reviewer",
    workspaceGrantId: "grant-repo",
    executionContextKey: "context-1",
    runtimeInstanceId: "runtime-1",
  };
  const providerPrepares = (peer: RecordingPeer) =>
    peer.sent.flatMap((frame) =>
      frame.type === "prepare" && frame.target === "provider" ? [frame] : [],
    );
  const connectReady = async () => {
    const gateway = createTestRunnerGateway({ heartbeatIntervalMs: 1_000 });
    placeAgent(gateway, placement());
    const peer = new RecordingPeer();
    const connection = await gateway.acceptConnection(
      principal(),
      hello(),
      peer,
    );
    await acknowledgeReady(
      connection,
      requireCommand(peer, "agent_runner.ensure"),
    );
    return { gateway, peer, connection };
  };

  it("carries the reviewed run's authorization flags only when the prepare has them", async () => {
    const { gateway, peer, connection } = await connectReady();
    const prepare = (runContext?: {
      human_interactions?: boolean;
      permission_review?: boolean;
    }) =>
      gateway.prepareProvider(prepareTarget, {
        runtime: { type: "codex" },
        sessionOptions: { thread_name: "Reviewer" },
        session: { threadId: "thread-existing" },
        contextViewRef: { view_digest: "a".repeat(64) },
        runContext,
      });

    expect(
      prepare({ human_interactions: true, permission_review: true }),
    ).toBeDefined();
    expect(prepare()).toBeDefined();
    await vi.waitFor(() => expect(providerPrepares(peer)).toHaveLength(2));
    const [withFlags, withoutFlags] = providerPrepares(peer);
    expect(withFlags).toMatchObject({
      run_context: { human_interactions: true, permission_review: true },
    });
    expect(withoutFlags).not.toHaveProperty("run_context");
    connection.disconnect();
  });

  it("sends a fresh prepare id per presence hint and never cancels on abort or close", async () => {
    const { gateway, peer, connection } = await connectReady();
    let releaseResolve!: () => void;
    const resolveGate = new Promise<void>((resolve) => {
      releaseResolve = resolve;
    });
    const provider = new RemoteCodexProvider({
      dispatcher: gateway,
      runtime: { type: "codex" },
      target: { ...prepareTarget, roomId: undefined } as never,
      contextRunResources: {
        async resolve() {
          await resolveGate;
          return { mcp_servers: [] };
        },
        currentContextViewRef: () => ({ view_digest: "a".repeat(64) }),
      },
    });
    const session = await provider.resumeSession(
      { threadId: "thread-existing" },
      {
        workingDirectory: "/workspace",
        threadName: "Reviewer",
        sandboxMode: "workspace-write",
        baseInstructions: "Review Room messages.",
        resources: { mcpServers: [] },
      },
    );

    provider.prepareForPresence(session);
    provider.prepareForPresence(session);
    await vi.waitFor(() => expect(providerPrepares(peer)).toHaveLength(2));
    const [first, second] = providerPrepares(peer);
    expect(first!.prepare_id).not.toBe(second!.prepare_id);
    const sentBeforeAbort = peer.sent.length;

    const controller = new AbortController();
    const started = provider.startRun(
      session,
      { type: "text", text: "work" },
      {
        runContext: { executionRunRef: "run-1", sourceInboxIds: ["inbox-1"] },
        signal: controller.signal,
      },
    );
    controller.abort();
    releaseResolve();
    await expect(started).rejects.toThrow();
    await provider.close();
    await flushEventLoopTurns();

    expect(peer.sent.slice(sentBeforeAbort)).toEqual([]);
    connection.disconnect();
  });

  it("allows per-operation reasoning_effort overrides while keeping runner type, model, and workspace pinned", () => {
    const state = new AgentRunnerDesiredState();
    const basePlacement = {
      computerId: "computer-local",
      tenantId: "tenant-acme",
      agentId: "agent-another-me",
      runtime: {
        type: "claude" as const,
        model: "claude-opus-4-6",
        reasoning_effort: "high" as const,
      },
      workspaceGrantId: "grant-files",
      registrationId: testRegistrationId("claude"),
      assignmentRevision: 1,
    };
    state.reconnect("computer-local", [basePlacement], []);
    const [command] = state.snapshotCommands({
      computerId: "computer-local",
      connectionEpoch: 1,
      createId: () => "cmd-1",
    });
    state.observe(command!, {
      type: "agent_runner.state",
      protocol_version: command!.protocol_version,
      command_id: command!.command_id,
      runner_id: command!.runner_id,
      connection_epoch: command!.connection_epoch,
      tenant_id: command!.tenant_id,
      agent_id: command!.agent_id,
      registration_id: basePlacement.registrationId,
      assignment_revision: basePlacement.assignmentRevision,
      runner_revision: command!.runner_revision,
      state: "ready",
      runner_pid: 101,
    });

    // Quick Ask overrides reasoning_effort to "low" on the same harness/model.
    const matched = state.assertOperation({
      computerId: basePlacement.computerId,
      tenantId: basePlacement.tenantId,
      agentId: basePlacement.agentId,
      workspaceGrantId: basePlacement.workspaceGrantId,
      runtime: {
        type: "claude",
        model: "claude-opus-4-6",
        reasoning_effort: "low",
      },
    });
    expect(matched.registrationId).toBe(basePlacement.registrationId);

    // Different model or harness must still be rejected.
    expect(() =>
      state.assertOperation({
        computerId: basePlacement.computerId,
        tenantId: basePlacement.tenantId,
        agentId: basePlacement.agentId,
        workspaceGrantId: basePlacement.workspaceGrantId,
        runtime: {
          type: "claude",
          model: "claude-sonnet-4-6",
          reasoning_effort: "low",
        },
      }),
    ).toThrow(/placement does not match/i);
    expect(() =>
      state.assertOperation({
        computerId: basePlacement.computerId,
        tenantId: basePlacement.tenantId,
        agentId: basePlacement.agentId,
        workspaceGrantId: basePlacement.workspaceGrantId,
        runtime: {
          type: "codex",
          model: "claude-opus-4-6",
          reasoning_effort: "low",
        },
      }),
    ).toThrow(/placement does not match/i);
  });

  it("applies reasoningEffortOverride per run and reverts to primary effort on the same session", async () => {
    const startedRequests: Array<{ runtime: unknown; session: unknown }> = [];
    const dispatcher = {
      async startOperation(target: {
        request: { runtime: unknown; session: unknown };
      }) {
        startedRequests.push({
          runtime: structuredClone(target.request.runtime),
          session: structuredClone(target.request.session),
        });
        return {
          events: (async function* () {
            yield {
              type: "run.started",
              session: { threadId: "thread-quick-1" },
            };
            yield { type: "message.delta", message_id: "m1", delta: "ok" };
            yield { type: "run.completed" };
          })(),
          result: Promise.resolve({
            type: "run",
            final_response: "ok",
            session: { threadId: "thread-quick-1" },
          }),
          async cancel() {},
        };
      },
    };
    const provider = new RemoteCodexProvider({
      dispatcher: dispatcher as never,
      runtime: {
        type: "codex",
        model: "gpt-5.4",
        reasoning_effort: "high",
      },
      reasoningEffortOverride: "low",
      target: { ...prepareTarget, roomId: undefined } as never,
      contextRunResources: {
        async resolve() {
          return { mcp_servers: [] };
        },
        currentContextViewRef: () => ({ view_digest: "a".repeat(64) }),
      },
    });
    const session = await provider.resumeSession(
      { threadId: "thread-quick-1" },
      {
        workingDirectory: "/workspace",
        threadName: "Quick Ask",
        sandboxMode: "workspace-write",
        baseInstructions: "Answer concisely.",
        resources: { mcpServers: [] },
      },
    );

    const run1 = await provider.startRun(
      session,
      { type: "text", text: "quick question" },
      {
        reasoningEffortOverride: "low",
        runContext: { executionRunRef: "run-1", sourceInboxIds: ["inbox-1"] },
      },
    );
    for await (const _event of run1.events) {
      // drain
    }
    await run1.wait();

    // After promotion, reasoningEffortOverride is absent; same session resumes at primary effort.
    const run2 = await provider.startRun(
      session,
      { type: "text", text: "deep follow-up" },
      {
        runContext: { executionRunRef: "run-2", sourceInboxIds: ["inbox-2"] },
      },
    );
    for await (const _event of run2.events) {
      // drain
    }
    await run2.wait();

    expect(startedRequests).toEqual([
      {
        runtime: { type: "codex", model: "gpt-5.4", reasoning_effort: "low" },
        session: { threadId: "thread-quick-1" },
      },
      {
        runtime: { type: "codex", model: "gpt-5.4", reasoning_effort: "high" },
        session: { threadId: "thread-quick-1" },
      },
    ]);
    await provider.close();
  });
});
