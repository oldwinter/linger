import fs from "node:fs/promises";
import path from "node:path";

import type {
  ActiveOperation,
  AgentToDaemonEnvelope,
  ModelInvoke,
  OperationStart,
  RunnerHello,
} from "@linger/wire-contracts/runner-gateway/types";
import { afterAll, describe, expect, it, vi } from "vitest";

import { encodeExecutionContextRef } from "../../../src/agent/executor/context-ref.js";
import { createLocalContextRuntimeBackend } from "../../../src/agent/executor/local-backend.js";
import type { ConcurrencyRange } from "../../../src/agent/runner-gateway/adaptive-limit.js";
import { LocalComputerModelError } from "../../../src/agent/runner-gateway/local-computer-management.js";
import {
  CHAIN_NEXT_STEP_MS,
  CONSTRAINED_LOCAL_FOREGROUND_QUIET_MS,
  ModelQueue,
  type ModelEndpoint,
} from "../../../src/agent/runner-gateway/model-queue.js";
import type {
  AntigravityModelRecoveryBudget,
  RunnerGateway,
  RunnerGatewayConnection,
  RunnerGatewayPeer,
  RunnerOperation,
} from "../../../src/agent/runner-gateway/runner-gateway.js";
import {
  modelCallPolicies,
  runPriorities,
  type ModelLease,
} from "../../../src/model-tasks.js";
import { readyContextScope } from "../test-support/ready-context-view.js";
import { createTestRunnerGateway } from "../test-support/runner-gateway.js";
import {
  acknowledgeEnsuredAgent,
  authenticatedPrincipal,
  contextHello,
  defaultAgentPlacement,
  event,
  hello,
  localContextViewIdentity,
  placeAgent,
  RecordingPeer,
  runTarget,
  sequenceIds,
  settlesWithin,
} from "./runner-gateway-fixtures.js";
import { runtimeDiagnostics } from "./runtime-diagnostics-fixture.js";

type QueueStrategy = "latency" | "batch_tps" | "pinned_local" | "passthrough";
type ConnPhase = "offline" | "reconciling" | "ready";
type DaemonLedgerState = "none" | "running" | "terminal";
type GwOpState = "none" | "running" | "terminal_retained" | "retired";
type GwOpPhase = "running" | "waiting_background";
type OpLeaseState = "none" | "active" | "suspended" | "resuming";
type GateState = "none" | "cooldown" | "half_open";
type LiveWaiterState = "none" | "waiting" | "admitted";
type OpRecoveryPhase =
  | "idle"
  | "waiting_preflight"
  | "waiting_start"
  | "retry_ready";

interface RunnerLifecycleTraceStep {
  readonly action: string;
  readonly qStrategy: QueueStrategy;
  readonly gwLastEpoch: number;
  readonly connEpoch: number;
  readonly connPhase: ConnPhase;
  readonly staleConnClosing: boolean;
  readonly daemonBoot: number;
  readonly daemonLedger: DaemonLedgerState;
  readonly daemonExecCount: number;
  readonly execAfterAccept: boolean;
  readonly gwOpState: GwOpState;
  readonly gwOpAccepted: boolean;
  readonly gwOpEpoch: number;
  readonly gwOpPhase: GwOpPhase;
  readonly opLeaseState: OpLeaseState;
  readonly qActive: number;
  readonly qSuspended: number;
  readonly qActiveNonBg: number;
  readonly qProbing: boolean;
  readonly gateState: GateState;
  readonly chainKept: boolean;
  readonly fgQuiet: boolean;
  readonly bgProbeActive: number;
  readonly liveWaiter: LiveWaiterState;
  readonly liveWorkKilledByStaleDisconnect: boolean;
  readonly opRecoveryPhase: OpRecoveryPhase;
  readonly opRecoveryCount: number;
  readonly opRecoveryEpoch: number;
  readonly opSucceeded?: boolean;
  readonly liveSucceeded?: boolean;
  readonly bgSucceeded?: boolean;
  readonly isChainCall?: boolean;
}

type StepOutcomeFields =
  | { readonly opSucceeded: boolean }
  | { readonly liveSucceeded: boolean }
  | { readonly bgSucceeded: boolean; readonly isChainCall: boolean };

interface RecordedTrace {
  readonly name: string;
  readonly steps: readonly RunnerLifecycleTraceStep[];
}

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

async function flushMicrotasks(turns = 6): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
}

function assertLifecycleInvariants(
  name: string,
  steps: readonly RunnerLifecycleTraceStep[],
): void {
  expect(steps.length, `${name}: trace must be non-empty`).toBeGreaterThan(0);
  for (const [idx, s] of steps.entries()) {
    const label = `${name}[${idx}:${s.action}]`;
    const expectedActive =
      (s.opLeaseState === "active" ? 1 : 0) +
      s.bgProbeActive +
      (s.liveWaiter === "admitted" ? 1 : 0);
    const expectedSusp =
      s.opLeaseState === "suspended" || s.opLeaseState === "resuming" ? 1 : 0;
    const expectedNonBg =
      (s.opLeaseState === "active" ? 1 : 0) +
      (s.liveWaiter === "admitted" ? 1 : 0);

    expect(s.qActive, `${label}: qActive consistency`).toBe(expectedActive);
    expect(s.qSuspended, `${label}: qSuspended consistency`).toBe(expectedSusp);
    expect(s.qActiveNonBg, `${label}: qActiveNonBg consistency`).toBe(
      expectedNonBg,
    );
    if (s.qStrategy === "passthrough") {
      expect(s.opLeaseState, `${label}: passthrough never resumes`).not.toBe(
        "resuming",
      );
      expect(s.liveWaiter, `${label}: passthrough never waits`).not.toBe(
        "waiting",
      );
      expect(s.fgQuiet, `${label}: passthrough never sets fgQuiet`).toBe(false);
      expect(s.chainKept, `${label}: passthrough never sets chainKept`).toBe(
        false,
      );
    } else {
      expect(
        s.qActiveNonBg,
        `${label}: protected single-slot cap`,
      ).toBeLessThanOrEqual(1);
    }
    if (s.action === "DeliverTerminal") {
      expect(typeof s.opSucceeded, `${label}: opSucceeded required`).toBe(
        "boolean",
      );
    }
    if (s.action === "ReleaseLiveWaiter") {
      expect(typeof s.liveSucceeded, `${label}: liveSucceeded required`).toBe(
        "boolean",
      );
    }
    if (s.action === "FinishBackgroundProbe") {
      expect(typeof s.bgSucceeded, `${label}: bgSucceeded required`).toBe(
        "boolean",
      );
      expect(typeof s.isChainCall, `${label}: isChainCall required`).toBe(
        "boolean",
      );
    }
    expect(s.execAfterAccept, `${label}: NoExecutionAfterAcceptance`).toBe(
      false,
    );
    expect(
      s.daemonExecCount,
      `${label}: AtMostOneNativeExecution`,
    ).toBeLessThanOrEqual(1);
    if (s.gwOpState === "terminal_retained" || s.gwOpState === "retired") {
      expect(s.opLeaseState, `${label}: TerminalOperationReleasesLease`).toBe(
        "none",
      );
    }
    expect(
      s.liveWorkKilledByStaleDisconnect,
      `${label}: ReplacementConnectionIsolated`,
    ).toBe(false);
    if (s.qProbing) {
      expect(s.qActiveNonBg, `${label}: ProbeIsolation nonBg`).toBe(0);
      expect(s.fgQuiet, `${label}: ProbeIsolation fgQuiet`).toBe(false);
      expect(s.opLeaseState, `${label}: ProbeIsolation resuming`).not.toBe(
        "resuming",
      );
      expect(s.liveWaiter, `${label}: ProbeIsolation waiting`).not.toBe(
        "waiting",
      );
    }
    expect(
      s.opRecoveryCount,
      `${label}: BoundedAntigravityRecovery count`,
    ).toBeLessThanOrEqual(1);
    if (s.opRecoveryPhase !== "idle") {
      expect(s.gwOpState, `${label}: recovery holds no op`).toBe("none");
      expect(s.opLeaseState, `${label}: recovery holds no lease`).toBe("none");
      expect(
        s.opRecoveryEpoch,
        `${label}: recovery has positive epoch`,
      ).toBeGreaterThan(0);
    }
  }
}

interface Deferred<T = void> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
}

function createDeferred<T = void>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

class InterceptingPeer extends RecordingPeer implements RunnerGatewayPeer {
  onEnvelope?: (envelope: AgentToDaemonEnvelope) => void;

  override async send(envelope: AgentToDaemonEnvelope): Promise<void> {
    this.onEnvelope?.(envelope);
    await super.send(envelope);
  }
}

interface GatewayHarnessOptions {
  readonly strategy: "passthrough" | "pinned_local" | "latency";
  readonly runtime?: "codex" | "pi" | "antigravity";
  readonly operationCancelTimeoutMs?: number;
  readonly antigravityModelRecoveryWaitMs?: number;
}

/**
 * Drives the real `RunnerGateway` + `RunnerConnections` + `RunnerOperations` +
 * `RunnerOperationState` + `RunnerModelInvocation` + `ModelQueue` stack with a
 * deterministic virtual clock and a Daemon ledger mirror, recording observable
 * state snapshots directly from `gateway.queueHealthSummary()` and wire frames.
 */
class RunnerGatewayTraceHarness {
  readonly gateway: RunnerGateway;
  readonly strategy: QueueStrategy;
  readonly runtime: "codex" | "pi" | "antigravity";
  readonly steps: RunnerLifecycleTraceStep[] = [];

  #nowMs = 1_000_000;
  #conn: RunnerGatewayConnection | undefined;
  #peer: InterceptingPeer | undefined;
  #staleConns: RunnerGatewayConnection[] = [];

  #gwLastEpoch = 0;
  #connEpoch = 0;
  #connPhase: ConnPhase = "offline";
  #staleConnClosing = false;
  #daemonBoot = 1;
  #daemonConnEpoch = 0;
  #daemonLedger: DaemonLedgerState = "none";
  #daemonExecCount = 0;
  #execAfterAccept = false;

  #op: RunnerOperation | undefined;
  #opStart: OperationStart | undefined;
  #opSeq = 0;
  #gwOpState: GwOpState = "none";
  #gwOpAccepted = false;
  #gwOpEpoch = 0;
  #gwOpPhase: GwOpPhase = "running";
  #opLeaseState: OpLeaseState = "none";
  #opResumePending = false;

  #liveWaiter: LiveWaiterState = "none";
  #liveWaiterOp: RunnerOperation | undefined;
  #liveWaiterStart: OperationStart | undefined;
  #liveWaiterPromise: Promise<RunnerOperation> | undefined;
  #liveWaiterRejectedByStale = false;

  #bgCalls: Array<{
    readonly promise: Promise<unknown>;
    invoke?: ModelInvoke;
    settled: boolean;
  }> = [];

  #opRecoveryPhase: OpRecoveryPhase = "idle";
  #opRecoveryCount = 0;
  #opRecoveryEpoch = 0;
  #diagRevision = 1;
  #antigravityBudget: AntigravityModelRecoveryBudget = { consumed: false };

  constructor(options: GatewayHarnessOptions) {
    this.strategy = options.strategy;
    this.runtime =
      options.runtime ?? (options.strategy === "passthrough" ? "codex" : "pi");
    this.gateway = createTestRunnerGateway({
      heartbeatIntervalMs: 60_000,
      operationCancelTimeoutMs: options.operationCancelTimeoutMs ?? 15,
      antigravityModelRecoveryWaitMs:
        options.antigravityModelRecoveryWaitMs ?? 2_000,
      now: () => this.#nowMs,
      createId: sequenceIds(),
    });
  }

  get connEpoch(): number {
    return this.#connEpoch;
  }

  get connection(): RunnerGatewayConnection | undefined {
    return this.#conn;
  }

  get peer(): InterceptingPeer | undefined {
    return this.#peer;
  }

  get antigravityBudget(): AntigravityModelRecoveryBudget {
    return this.#antigravityBudget;
  }

  #buildHello(
    activeOperations: ActiveOperation[] = [],
    overrides: { emptyRuntimes?: boolean; degradedAntigravity?: boolean } = {},
  ): RunnerHello {
    if (overrides.emptyRuntimes) {
      // Offer only an unrelated runtime so runner.hello passes schema validation
      // (runtime_diagnostics requires >= 1 item) while the placed Pi agent is
      // not offered, triggering host_restart abandonment on reconciliation.
      return {
        ...hello(activeOperations, 2),
        runtimes: ["codex"],
        runtime_diagnostics: runtimeDiagnostics({
          ready: ["codex"],
          link: "api",
        }),
      };
    }
    if (this.runtime === "antigravity") {
      const models = overrides.degradedAntigravity
        ? [
            {
              id: "gemini-4-hydrogen",
              label: "Gemini 4 Hydrogen",
              allowed_reasoning_effort: [],
            },
          ]
        : [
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
          ];
      return {
        ...contextHello(activeOperations),
        runtimes: ["antigravity"],
        runtime_diagnostics: [
          {
            type: "antigravity",
            status: "ready",
            protocol: "acp",
            checked_at: "2026-12-16T00:00:00Z",
            account_email: "acct-a@example.com",
            models,
          },
        ],
      };
    }
    if (this.runtime === "pi") {
      const diagnostics = runtimeDiagnostics({ ready: ["pi"], link: "api" });
      const piDiag = diagnostics.find((diag) => diag.type === "pi")!;
      piDiag.models = [
        {
          id: "localmodels-lib-qwen/Qwen",
          label: "Qwen",
          allowed_reasoning_effort: [],
          link: "api",
          ...(this.strategy === "pinned_local" ? { concurrency: 1 } : {}),
        },
      ];
      return {
        ...hello(activeOperations, 2),
        runtimes: ["pi"],
        runtime_diagnostics: diagnostics,
      };
    }
    return {
      ...hello(activeOperations, 2),
      runtimes: ["codex"],
      runtime_diagnostics: runtimeDiagnostics({
        ready: ["codex"],
        link: "api",
      }),
    };
  }

  #placement() {
    if (this.runtime === "antigravity") {
      return defaultAgentPlacement({
        workspaceGrantId: "grant-owner",
        runtime: { type: "antigravity", model: "gemini-4-neon" },
      });
    }
    if (this.runtime === "pi") {
      return defaultAgentPlacement({
        runtime: { type: "pi", model: "localmodels-lib-qwen/Qwen" },
      });
    }
    return defaultAgentPlacement({ runtime: { type: "codex" } });
  }

  #opTarget(contextSuffix = "primary") {
    if (this.runtime === "antigravity") {
      const ctx = localContextViewIdentity();
      return {
        tenantId: ctx.tenantId,
        ownerActorId: "actor-alice",
        runnerId: ctx.computerId,
        executionContextKey: `${ctx.executionContextKey}-${contextSuffix}`,
        runtimeInstanceId: `${ctx.runtimeInstanceId}-${contextSuffix}`,
        contextViewRef: { view_digest: ctx.viewDigest },
        agentId: ctx.agentId,
        workspaceGrantId: ctx.workspaceGrantId,
        request: {
          kind: "run.start" as const,
          runtime: {
            type: "antigravity" as const,
            model: "gemini-4-neon",
          },
          session_options: { thread_name: "Reviewer" },
          session: { threadId: `thread-${contextSuffix}` },
          input: { type: "text" as const, text: "Review" },
          run_context: {
            execution_run_ref: `run-${contextSuffix}`,
            source_inbox_ids: ["room:room-main"],
          },
          run_resources: { mcp_servers: [] },
        },
      };
    }
    const base = runTarget();
    return {
      ...base,
      ...readyContextScope(contextSuffix),
      request: {
        ...base.request,
        runtime:
          this.runtime === "pi"
            ? ({
                type: "pi" as const,
                model: "localmodels-lib-qwen/Qwen",
              } as const)
            : ({ type: "codex" as const } as const),
        run_context: {
          execution_run_ref: `run-${contextSuffix}`,
          source_inbox_ids: ["room:room-main"],
        },
      },
    };
  }

  #laneHealth() {
    const summary = this.gateway.queueHealthSummary("runner-local");
    return summary.lanes.find((l) => l.runtime_type === this.runtime);
  }

  record(action: string, outcome?: StepOutcomeFields): void {
    const lane = this.#laneHealth();
    const qActive = lane?.active_leases ?? 0;
    const qSuspended = lane?.suspended_leases ?? 0;
    const bgProbeActive = this.#bgCalls.filter(
      (c) => !c.settled && c.invoke !== undefined,
    ).length;
    const qActiveNonBg = Math.max(0, qActive - bgProbeActive);
    const qProbing = lane?.probing_concurrency != null;
    const quietRemainingMs = lane?.quiet_window_remaining_ms ?? 0;
    const fgQuiet =
      this.strategy === "latency" || this.strategy === "pinned_local"
        ? quietRemainingMs > CHAIN_NEXT_STEP_MS
        : false;
    const chainKept =
      this.strategy !== "passthrough" &&
      quietRemainingMs > 0 &&
      quietRemainingMs <= CHAIN_NEXT_STEP_MS;

    const step: RunnerLifecycleTraceStep = {
      action,
      qStrategy: this.strategy,
      gwLastEpoch: this.#gwLastEpoch,
      connEpoch: this.#connEpoch,
      connPhase: this.#connPhase,
      staleConnClosing: this.#staleConnClosing,
      daemonBoot: this.#daemonBoot,
      daemonLedger: this.#daemonLedger,
      daemonExecCount: this.#daemonExecCount,
      execAfterAccept: this.#execAfterAccept,
      gwOpState: this.#gwOpState,
      gwOpAccepted: this.#gwOpAccepted,
      gwOpEpoch: this.#gwOpEpoch,
      gwOpPhase: this.#gwOpPhase,
      opLeaseState: this.#opLeaseState,
      qActive,
      qSuspended,
      qActiveNonBg,
      qProbing,
      gateState: "none",
      chainKept,
      fgQuiet,
      bgProbeActive,
      liveWaiter: this.#liveWaiter,
      liveWorkKilledByStaleDisconnect: this.#liveWaiterRejectedByStale,
      opRecoveryPhase: this.#opRecoveryPhase,
      opRecoveryCount: this.#opRecoveryCount,
      opRecoveryEpoch: this.#opRecoveryEpoch,
      ...(outcome ?? {}),
    };
    this.steps.push(step);
  }

  async connect(
    options: {
      emptyRuntimes?: boolean;
      degradedAntigravity?: boolean;
      skipReconcile?: boolean;
    } = {},
  ): Promise<void> {
    if (this.#gwLastEpoch === 0) {
      placeAgent(this.gateway, this.#placement());
    }
    const isReplace = this.#connPhase !== "offline";
    const previousConn = isReplace ? this.#conn : undefined;
    const peer = new InterceptingPeer();
    let welcomedEpoch = 0;

    peer.onEnvelope = (envelope) => {
      if (envelope.type === "runner.welcome") {
        welcomedEpoch = envelope.connection_epoch;
      }
    };

    const activeOperations: ActiveOperation[] =
      this.#daemonLedger === "running" && this.#opStart
        ? [
            {
              protocol_version: this.#opStart.protocol_version,
              host_access: this.#opStart.host_access,
              execution_context_key: this.#opStart.execution_context_key,
              runtime_instance_id: this.#opStart.runtime_instance_id,
              context_view_ref: this.#opStart.context_view_ref,
              tenant_id: this.#opStart.tenant_id,
              runner_id: this.#opStart.runner_id,
              agent_id: this.#opStart.agent_id,
              operation_id: this.#opStart.operation_id,
              registration_id: this.#opStart.registration_id,
              assignment_revision: this.#opStart.assignment_revision,
              connection_epoch: this.#opStart.connection_epoch,
              runner_revision: this.#opStart.runner_revision,
              generation: this.#opStart.generation,
              execution_lease_id: this.#opStart.execution_lease_id,
              workspace_grant_id: this.#opStart.workspace_grant_id,
              runtime_type: this.#opStart.runtime_type,
              kind: "run.start",
              last_emitted_seq: this.#opSeq,
              last_acked_seq: this.#opSeq,
            },
          ]
        : [];

    const helloFrame = this.#buildHello(activeOperations, options);

    const conn = await this.gateway.acceptConnection(
      authenticatedPrincipal(),
      helloFrame,
      peer,
    );

    expect(welcomedEpoch).toBeGreaterThan(this.#gwLastEpoch);
    this.#gwLastEpoch = welcomedEpoch;
    this.#connEpoch = welcomedEpoch;
    this.#daemonConnEpoch = welcomedEpoch;
    this.#conn = conn;
    this.#peer = peer;

    if (isReplace && previousConn) {
      this.#staleConns.push(previousConn);
      this.#staleConnClosing = true;
      for (const bg of this.#bgCalls) {
        bg.settled = true;
      }
      if (this.#opLeaseState === "resuming") {
        this.#opLeaseState = "suspended";
        this.#opResumePending = false;
      }
      if (this.#liveWaiter === "waiting") {
        this.#liveWaiter = "none";
        this.#liveWaiterPromise = undefined;
      }
    }

    if (options.emptyRuntimes) {
      // With emptyRuntimes, acceptConnection already ran completeOperationReconciliation
      // and abandoned any unretained op as host_restart.
      // Record ConnectFresh/ReplaceConnection before ReconcileAbandonHostRestart
      // using the pre-abandon lease state only when no op was running, OR better:
      // when an op IS running, intercept runner.welcome before reconcile!
      this.#connPhase = "ready";
      if (this.#gwOpState === "running" && this.#daemonLedger !== "running") {
        // Re-record clean 2-step sequence by checking actual post-reconcile state:
        // We handle host_restart with a dedicated helper that pauses at welcome!
        this.#gwOpState = "retired";
        this.#opLeaseState = "none";
        this.record("ReconcileAbandonHostRestart");
        return;
      }
    }

    this.#connPhase = "reconciling";
    this.record(isReplace ? "ReplaceConnection" : "ConnectFresh");

    if (!options.skipReconcile) {
      await this.reconcileComplete();
    }
  }

  /**
   * Connects with `runtimes: []` while pausing inside `runner.welcome` so we
   * record the genuine `ConnectFresh` state BEFORE `completeOperationReconciliation`
   * abandons the unretained operation with `ReconcileAbandonHostRestart`.
   */
  async connectAndAbandonHostRestart(): Promise<void> {
    const peer = new InterceptingPeer();
    const welcomeEntered = createDeferred<void>();
    const releaseWelcome = createDeferred<void>();
    let welcomedEpoch = 0;

    const origSend = peer.send.bind(peer);
    peer.send = async (envelope) => {
      if (envelope.type === "runner.welcome") {
        welcomedEpoch = envelope.connection_epoch;
        await origSend(envelope);
        welcomeEntered.resolve();
        await releaseWelcome.promise;
        return;
      }
      await origSend(envelope);
    };

    const acceptPromise = this.gateway.acceptConnection(
      authenticatedPrincipal(),
      this.#buildHello([], { emptyRuntimes: true }),
      peer,
    );

    const outcome = await Promise.race([
      welcomeEntered.promise.then(() => "welcome" as const),
      acceptPromise.then(
        () => "accepted_early" as const,
        (error: unknown) => ({ error }),
      ),
    ]);
    if (typeof outcome === "object") {
      throw outcome.error;
    }
    expect(outcome).toBe("welcome");
    this.#gwLastEpoch = welcomedEpoch;
    this.#connEpoch = welcomedEpoch;
    this.#daemonConnEpoch = welcomedEpoch;
    this.#connPhase = "reconciling";
    this.record("ConnectFresh");

    releaseWelcome.resolve();
    const conn = await acceptPromise;
    await flushMicrotasks();

    this.#conn = conn;
    this.#peer = peer;
    this.#connPhase = "ready";
    this.#gwOpState = "retired";
    this.#opLeaseState = "none";
    this.record("ReconcileAbandonHostRestart");
  }

  async reconcileComplete(): Promise<void> {
    if (!this.#conn || !this.#peer) {
      throw new Error("Expected active connection to reconcile");
    }
    const ensureCount = this.#peer.sent.filter(
      (e) => e.type === "agent_runner.ensure",
    ).length;
    if (ensureCount > 0) {
      await acknowledgeEnsuredAgent(this.#conn, this.#peer, true);
    }
    await flushMicrotasks();
    this.#connPhase = "ready";
    // Check if a suspended running operation re-entered resume during reconciliation.
    if (
      this.#gwOpState === "running" &&
      this.#gwOpPhase === "running" &&
      this.#opLeaseState === "suspended"
    ) {
      const lane = this.#laneHealth();
      const expectedNonBg = (lane?.active_leases ?? 0) - this.#activeBgCount();
      const liveActive = this.#liveWaiter === "admitted" ? 1 : 0;
      if (expectedNonBg > liveActive) {
        this.#opLeaseState = "active";
        this.#opResumePending = false;
      } else {
        this.#opLeaseState = "resuming";
        this.#opResumePending = true;
      }
    }
    this.record("ReconcileComplete");
  }

  #activeBgCount(): number {
    return this.#bgCalls.filter((c) => !c.settled && c.invoke !== undefined)
      .length;
  }

  async disconnectCurrent(): Promise<void> {
    if (!this.#conn) throw new Error("No active connection");
    const conn = this.#conn;
    this.#conn = undefined;
    conn.disconnect();
    await flushMicrotasks();

    this.#connPhase = "offline";
    this.#daemonConnEpoch = 0;
    for (const bg of this.#bgCalls) {
      bg.settled = true;
    }
    if (this.#opLeaseState === "resuming") {
      this.#opLeaseState = "suspended";
    }
    if (this.#liveWaiter === "waiting") {
      this.#liveWaiter = "none";
      this.#liveWaiterPromise = undefined;
    }
    this.record("ConnectionDrop");
  }

  async fireStaleDisconnect(): Promise<void> {
    const stale = this.#staleConns.shift();
    if (!stale) throw new Error("No stale connection pending disconnect");
    stale.disconnect();
    await flushMicrotasks();
    this.#staleConnClosing = this.#staleConns.length > 0;
    this.record("StaleDisconnectFires");
  }

  async daemonCrashRestart(): Promise<void> {
    this.#daemonBoot = 2;
    this.#daemonConnEpoch = 0;
    this.#daemonLedger = "none";
    if (this.#conn && this.#connPhase !== "offline") {
      const conn = this.#conn;
      this.#conn = undefined;
      conn.disconnect();
      await flushMicrotasks();
      this.#connPhase = "offline";
      for (const bg of this.#bgCalls) {
        bg.settled = true;
      }
      if (this.#opLeaseState === "resuming") {
        this.#opLeaseState = "suspended";
        this.#opResumePending = false;
      }
      if (this.#liveWaiter === "waiting") {
        this.#liveWaiter = "none";
        this.#liveWaiterPromise = undefined;
      }
    }
    this.record("DaemonCrashRestart");
  }

  async startOperation(
    options: { budget?: AntigravityModelRecoveryBudget } = {},
  ): Promise<void> {
    if (!this.#peer) throw new Error("Expected connected peer");
    const target = {
      ...this.#opTarget("primary"),
      ...(options.budget
        ? { antigravityModelRecoveryBudget: options.budget }
        : {}),
    };
    const op = await this.gateway.startOperation(target);
    void op.result.catch(() => undefined);
    const start = this.#peer.sent
      .filter((c): c is OperationStart => c.type === "operation.start")
      .at(-1)!;
    expect(start).toBeDefined();
    this.#op = op;
    this.#opStart = start;
    this.#opSeq = 0;
    this.#gwOpState = "running";
    this.#gwOpAccepted = false;
    this.#gwOpEpoch = start.connection_epoch;
    this.#gwOpPhase = "running";
    this.#opLeaseState = "active";
    this.#opRecoveryPhase = "idle";
    this.record("GatewayStartOp");
  }

  /**
   * Simulates Daemon `handleOperationStart` on the latest `operation.start`
   * (or idempotent retained-operation reconciliation when `MemoryLedger`
   * already holds the running operation).
   */
  daemonHandleLatestStart(): void {
    if (!this.#peer) throw new Error("Expected peer");
    const start = this.#peer.sent
      .filter((c): c is OperationStart => c.type === "operation.start")
      .at(-1);

    if (this.#daemonLedger !== "none") {
      // Idempotent duplicate start / retained operation ignored by MemoryLedger.Begin.
    } else if (!start) {
      throw new Error("Expected operation.start on peer");
    } else if (start.connection_epoch !== this.#daemonConnEpoch) {
      // Stale epoch guard (finishStaleEpochStart): refuses native execution!
      this.#daemonLedger = "terminal";
    } else {
      this.#daemonLedger = "running";
      this.#daemonExecCount += 1;
      if (this.#gwOpAccepted) {
        this.#execAfterAccept = true;
      }
    }
    this.record("DaemonHandleStart");
  }

  daemonDrainRejectLatestStart(): void {
    if (!this.#peer) throw new Error("Expected peer");
    const start = this.#peer.sent
      .filter((c): c is OperationStart => c.type === "operation.start")
      .at(-1);
    if (!start) throw new Error("Expected operation.start on peer");
    // Draining Daemon refuses admission without mutating ledger or executing.
    this.record("DaemonDrainRejectStart");
  }

  async deliverAccepted(): Promise<void> {
    if (!this.#conn || !this.#opStart) {
      throw new Error("Expected connection and operation.start");
    }
    this.#opSeq += 1;
    await this.#conn.receive(
      event(this.#opStart, this.#opSeq, {
        type: "operation.accepted",
        command_id: this.#opStart.command_id,
        runner_pid: 100,
      }),
    );
    await flushMicrotasks();
    if (this.#gwOpState === "running") {
      this.#gwOpAccepted = true;
    }
    this.record("DeliverAccepted");
  }

  daemonCompleteOp(): void {
    if (this.#daemonLedger !== "running") {
      throw new Error("Expected running operation in Daemon ledger");
    }
    this.#daemonLedger = "terminal";
    this.record("DaemonCompleteOp");
  }

  async deliverTerminal(
    kind: "completed" | "stale_epoch_failed" | "drain_rejected" = "completed",
  ): Promise<void> {
    if (!this.#conn || !this.#opStart) {
      throw new Error("Expected connection and operation.start");
    }
    this.#opSeq += 1;
    if (kind === "completed") {
      await this.#conn.receive(
        event(this.#opStart, this.#opSeq, {
          type: "operation.completed",
          result: {
            type: "run",
            final_response: "done",
            session: { thread_id: "thread-primary" },
          },
        }),
      );
    } else {
      await this.#conn.receive(
        event(this.#opStart, this.#opSeq, {
          type: "operation.failed",
          stage:
            kind === "drain_rejected"
              ? "operation_admission"
              : "runtime_execution",
          error:
            kind === "drain_rejected"
              ? {
                  code: "EXECUTION_NOT_ADMITTED",
                  message: "Daemon is draining",
                  retryable: true,
                }
              : {
                  code: "DAEMON_RESTARTED",
                  message: "Local Computer Daemon restarted",
                  retryable: false,
                },
        }),
      );
    }
    await flushMicrotasks();
    if (this.#op) {
      await this.#op.result.catch(() => undefined);
    }
    this.#gwOpState = "retired";
    this.#opLeaseState = "none";
    this.#opResumePending = false;
    await this.#syncLiveWaiterAdmission();
    this.record("DeliverTerminal", { opSucceeded: kind === "completed" });
  }

  async cancelTimeout(): Promise<void> {
    if (!this.#op) throw new Error("Expected running operation");
    await this.#op.cancel("user_stop");
    await this.#op.result.catch(() => undefined);
    await flushMicrotasks();
    this.#gwOpState = "retired";
    this.#opLeaseState = "none";
    this.#opResumePending = false;
    await this.#syncLiveWaiterAdmission();
    this.record("GatewayCancelTimeout");
  }

  async deliverBgWaiting(): Promise<void> {
    if (!this.#conn || !this.#opStart) {
      throw new Error("Expected connection and operation.start");
    }
    this.#opSeq += 1;
    await this.#conn.receive(
      event(this.#opStart, this.#opSeq, {
        type: "operation.event",
        event: {
          type: "run.background_waiting",
          observed_at_unix_ms: this.#nowMs,
          tools: [
            {
              call_id: "call-1",
              tool_name: "schedule",
              started_at_unix_ms: this.#nowMs,
            },
          ],
        },
      }),
    );
    await flushMicrotasks();
    this.#gwOpPhase = "waiting_background";
    this.#opLeaseState = "suspended";
    this.#opResumePending = false;
    await this.#syncLiveWaiterAdmission();
    this.record("DeliverBgWaiting");
  }

  async deliverBgResumed(): Promise<void> {
    if (!this.#conn || !this.#opStart) {
      throw new Error("Expected connection and operation.start");
    }
    this.#opSeq += 1;
    await this.#conn.receive(
      event(this.#opStart, this.#opSeq, {
        type: "operation.event",
        event: {
          type: "run.background_resumed",
          observed_at_unix_ms: this.#nowMs,
          trigger: "user_input",
        },
      }),
    );
    await flushMicrotasks();
    this.#gwOpPhase = "running";
    const lane = this.#laneHealth();
    if ((lane?.suspended_leases ?? 0) === 0) {
      this.#opLeaseState = "active";
      this.#opResumePending = false;
    } else {
      this.#opLeaseState = "resuming";
      this.#opResumePending = true;
    }
    this.record("DeliverBgResumed");
  }

  async queueLiveWaiter(): Promise<void> {
    if (!this.#peer) throw new Error("Expected connected peer");
    const target = this.#opTarget("live-waiter");
    const promise = this.gateway.startOperation(target);
    this.#liveWaiterPromise = promise;
    void promise.then(
      (op) => {
        void op.result.catch(() => undefined);
      },
      () => {
        if (this.#staleConnClosing) {
          this.#liveWaiterRejectedByStale = true;
        }
      },
    );

    const admittedImmediately = await settlesWithin(promise, 15);
    if (admittedImmediately) {
      this.#liveWaiterOp = await promise;
      this.#liveWaiterStart = this.#peer.sent
        .filter((c): c is OperationStart => c.type === "operation.start")
        .at(-1);
      this.#liveWaiter = "admitted";
    } else {
      this.#liveWaiter = "waiting";
    }
    this.record("QueueLiveWaiter");
  }

  async #syncLiveWaiterAdmission(): Promise<void> {
    if (this.#liveWaiter !== "waiting" || !this.#liveWaiterPromise) return;
    const admitted = await settlesWithin(this.#liveWaiterPromise, 25);
    if (admitted && this.#peer) {
      this.#liveWaiterOp = await this.#liveWaiterPromise;
      this.#liveWaiterStart = this.#peer.sent
        .filter((c): c is OperationStart => c.type === "operation.start")
        .at(-1);
      this.#liveWaiter = "admitted";
    }
  }

  async releaseLiveWaiter(): Promise<void> {
    if (!this.#conn || !this.#liveWaiterStart || !this.#liveWaiterOp) {
      throw new Error("Expected admitted live waiter");
    }
    await this.#conn.receive(
      event(this.#liveWaiterStart, 1, {
        type: "operation.accepted",
        command_id: this.#liveWaiterStart.command_id,
        runner_pid: 101,
      }),
    );
    await this.#conn.receive(
      event(this.#liveWaiterStart, 2, {
        type: "operation.completed",
        result: {
          type: "run",
          final_response: "live done",
          session: { thread_id: "thread-live" },
        },
      }),
    );
    await this.#liveWaiterOp.result.catch(() => undefined);
    await flushMicrotasks();

    this.#liveWaiter = "none";
    this.#liveWaiterOp = undefined;
    this.#liveWaiterStart = undefined;
    this.#liveWaiterPromise = undefined;
    if (this.#opResumePending) {
      const lane = this.#laneHealth();
      if ((lane?.suspended_leases ?? 0) === 0) {
        this.#opLeaseState = "active";
        this.#opResumePending = false;
      }
    }
    this.record("ReleaseLiveWaiter", { liveSucceeded: true });
  }

  async startBackgroundCall(): Promise<void> {
    if (!this.#peer) throw new Error("Expected connected peer");
    const prevInvokes = this.#peer.sent.filter(
      (e): e is ModelInvoke =>
        e.type === "execute" && e.kind === "model_invoke",
    ).length;

    const entry: {
      promise: Promise<unknown>;
      invoke?: ModelInvoke;
      settled: boolean;
    } = {
      promise: Promise.resolve(),
      settled: false,
    };

    entry.promise = this.gateway
      .invokeModel("runner-local", {
        tenantId: "tenant-acme",
        ownerActorId: "actor-alice",
        agentId: "agent-reviewer",
        runtimeType: this.runtime,
        ...(this.runtime === "pi"
          ? { model: "localmodels-lib-qwen/Qwen" }
          : {}),
        mode: "structured",
        reasoningEffort: "low",
        instructions: "Summarize.",
        input: "Notes",
        outputSchema: { type: "object" },
        timeoutMs: 30_000,
        queue: {
          priority: modelCallPolicies.memory.priority,
          kind: "memory",
          key: `bg:${this.#bgCalls.length + 1}`,
        },
        signal: new AbortController().signal,
      })
      .catch(() => undefined)
      .finally(() => {
        entry.settled = true;
      });
    this.#bgCalls.push(entry);

    await vi.waitFor(() => {
      const invokes = this.#peer!.sent.filter(
        (e): e is ModelInvoke =>
          e.type === "execute" && e.kind === "model_invoke",
      );
      expect(invokes.length).toBeGreaterThan(prevInvokes);
      entry.invoke = invokes.at(-1);
    });
    this.record("StartBackgroundCall");
  }

  async finishBackgroundCall(): Promise<void> {
    if (!this.#conn) throw new Error("Expected connected peer");
    const active = this.#bgCalls.find((c) => !c.settled && c.invoke);
    if (!active?.invoke) throw new Error("Expected active background call");
    await this.#conn.receive({
      type: "executed",
      kind: "model_invoke",
      command_id: active.invoke.command_id,
      runner_id: "runner-local",
      invoke_id: active.invoke.invoke_id,
      outcome: "completed",
      text: '{"summary":"ok"}',
      duration_ms: 400,
    });
    await active.promise;
    await flushMicrotasks();
    this.record("FinishBackgroundProbe", {
      bgSucceeded: true,
      isChainCall: false,
    });
  }

  async expireFgQuiet(): Promise<void> {
    this.#nowMs += CONSTRAINED_LOCAL_FOREGROUND_QUIET_MS + 100;
    await flushMicrotasks();
    this.record("FgQuietExpire");
  }

  async runAntigravityPreflightRecovery(): Promise<void> {
    if (!this.#conn || !this.#peer) throw new Error("Expected connection");
    const conn = this.#conn;
    const peer = this.#peer;
    const vaultSent = createDeferred<void>();
    const releaseDiag = createDeferred<void>();
    const origSend = peer.send.bind(peer);
    peer.send = async (envelope) => {
      await origSend(envelope);
      if (
        envelope.type === "execute" &&
        envelope.kind === "antigravity_vault"
      ) {
        vaultSent.resolve();
        await releaseDiag.promise;
        const rev = ++this.#diagRevision;
        await conn.receive({
          type: "runner.runtime_diagnostics",
          protocol_version: "2",
          runner_id: "runner-local",
          revision: rev,
          sent_at: "2026-12-16T00:00:02Z",
          runtime_diagnostics: [
            {
              type: "antigravity",
              status: "ready",
              protocol: "acp",
              checked_at: "2026-12-16T00:00:02Z",
              account_email: "acct-b@example.com",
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
      }
      if (envelope.type === "agent_runner.ensure") {
        queueMicrotask(() => {
          void acknowledgeEnsuredAgent(conn, peer);
        });
      }
    };

    const backend = createLocalContextRuntimeBackend({
      gateway: this.gateway,
      contextViewContent: {
        snapshot: async () => ({
          viewDigest: "a".repeat(64),
          release: () => undefined,
        }),
        publishMedia: () => ({
          sha256: "0".repeat(64),
          release: () => undefined,
        }),
        contentUrl: () => "https://agent.example/v1/context-content/token",
        handle: async () => new Response(null, { status: 404 }),
      },
      mcpRelay: {
        register: () => [],
        rebind: () => undefined,
        revoke: () => undefined,
      },
    });
    const ctx = localContextViewIdentity();
    const ref = { kind: "meta" as const, agentId: ctx.agentId, roomId: "r-1" };
    void encodeExecutionContextRef(ref);

    const preflightPromise = backend.preflight!({
      ref,
      runtime: {
        type: "local",
        model: "gemini-4-neon",
        placement: {
          type: "local",
          tenantId: ctx.tenantId,
          ownerActorId: "actor-alice",
          computerId: ctx.computerId,
          runtimeType: "antigravity",
          workspaceGrantId: ctx.workspaceGrantId,
          assignmentRevision: 1,
        },
      },
      signal: new AbortController().signal,
    });

    await vaultSent.promise;
    this.#opRecoveryPhase = "waiting_preflight";
    this.#opRecoveryCount += 1;
    this.#opRecoveryEpoch = this.#connEpoch;
    this.record("GatewayPreflightRecover");

    releaseDiag.resolve();
    const result = await preflightPromise;
    expect(result).toEqual({ instructionTier: "compact" });
    this.#antigravityBudget.consumed = true;
    this.#opRecoveryPhase = "idle";
    this.#opRecoveryEpoch = 0;
    this.record("GatewayPreflightRecoverFinish");
  }

  async runAntigravityStartOpRecovery(
    mode: "succeed_and_dispatch" | "abort_unchanged" | "disconnect" | "replace",
  ): Promise<void> {
    if (!this.#conn || !this.#peer) throw new Error("Expected connection");
    const conn = this.#conn;
    const peer = this.#peer;
    const vaultSent = createDeferred<{
      command_id: string;
      expires_at: string;
    }>();
    const releaseAction = createDeferred<void>();
    const origSend = peer.send.bind(peer);

    let recoverSucceedRecorded = false;
    peer.send = async (envelope) => {
      await origSend(envelope);
      if (
        envelope.type === "execute" &&
        envelope.kind === "antigravity_vault"
      ) {
        vaultSent.resolve({
          command_id: envelope.command_id,
          expires_at: envelope.expires_at,
        });
        await releaseAction.promise;
        if (mode === "succeed_and_dispatch") {
          const rev = ++this.#diagRevision;
          await conn.receive({
            type: "runner.runtime_diagnostics",
            protocol_version: "2",
            runner_id: "runner-local",
            revision: rev,
            sent_at: "2026-12-16T00:00:02Z",
            runtime_diagnostics: [
              {
                type: "antigravity",
                status: "ready",
                protocol: "acp",
                checked_at: "2026-12-16T00:00:02Z",
                account_email: "acct-b@example.com",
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
          if (!recoverSucceedRecorded) {
            recoverSucceedRecorded = true;
            this.#opRecoveryPhase = "retry_ready";
            this.record("GatewayStartOpRecoverSucceed");
          }
        } else if (mode === "abort_unchanged") {
          await conn.receive({
            type: "executed",
            kind: "antigravity_vault",
            action: "list",
            outcome: "succeeded",
            protocol_version: "2",
            command_id: envelope.command_id,
            runner_id: envelope.runner_id,
            tenant_id: envelope.tenant_id,
            owner_actor_id: envelope.owner_actor_id,
            connection_epoch: envelope.connection_epoch,
            expires_at: envelope.expires_at,
            snapshot: {
              source: "orca",
              orca_installed: true,
              storage_mode: "orca",
              current_account: {
                present: true,
                account_id: "acct-a",
                email: "acct-a@example.com",
                display_name: "acct-a@example.com",
                storage_mode: "orca",
              },
              accounts: [
                {
                  id: "acct-a",
                  email: "acct-a@example.com",
                  display_name: "acct-a@example.com",
                  is_active: true,
                  is_selected: true,
                },
              ],
            },
          });
        }
      }
      if (envelope.type === "agent_runner.ensure") {
        queueMicrotask(() => {
          void acknowledgeEnsuredAgent(conn, peer);
        });
      }
    };

    const startPromise = this.gateway.startOperation({
      ...this.#opTarget("primary"),
      antigravityModelRecoveryBudget: this.#antigravityBudget,
    });

    await vaultSent.promise;
    this.#opRecoveryPhase = "waiting_start";
    this.#opRecoveryCount += 1;
    this.#opRecoveryEpoch = this.#connEpoch;
    this.record("GatewayStartOpRecover");

    if (mode === "succeed_and_dispatch") {
      releaseAction.resolve();
      const op = await startPromise;
      void op.result.catch(() => undefined);
      expect(recoverSucceedRecorded).toBe(true);

      const start = peer.sent
        .filter((c): c is OperationStart => c.type === "operation.start")
        .at(-1)!;
      expect(start).toBeDefined();
      expect(start.connection_epoch).toBe(this.#opRecoveryEpoch);
      this.#op = op;
      this.#opStart = start;
      this.#opSeq = 0;
      this.#gwOpState = "running";
      this.#gwOpAccepted = false;
      this.#gwOpEpoch = start.connection_epoch;
      this.#gwOpPhase = "running";
      this.#opLeaseState = "active";
      this.#opRecoveryPhase = "idle";
      this.record("GatewayStartOp");
      return;
    }

    if (mode === "abort_unchanged") {
      releaseAction.resolve();
      await expect(startPromise).rejects.toBeInstanceOf(
        LocalComputerModelError,
      );
      this.#opRecoveryPhase = "idle";
      this.#opRecoveryEpoch = 0;
      this.record("GatewayStartOpRecoverAbort");
      return;
    }

    if (mode === "disconnect") {
      releaseAction.resolve();
      await this.disconnectCurrent();
      await expect(startPromise).rejects.toBeInstanceOf(
        LocalComputerModelError,
      );
      this.#opRecoveryPhase = "idle";
      this.#opRecoveryEpoch = 0;
      this.record("GatewayStartOpRecoverAbort");
      return;
    }

    // mode === "replace"
    releaseAction.resolve();
    await this.connect({ degradedAntigravity: false, skipReconcile: true });
    await expect(startPromise).rejects.toBeInstanceOf(LocalComputerModelError);
    this.#opRecoveryPhase = "idle";
    this.#opRecoveryEpoch = 0;
    this.record("GatewayStartOpRecoverAbort");
  }

  markQuiescent(): void {
    this.record("Quiescent");
  }

  close(): void {
    this.gateway.close();
  }
}

/**
 * Drives the real `ModelQueue` + `AdaptiveLimit` classes directly under all 4
 * strategies (`latency`, `batch_tps`, `pinned_local`, `passthrough`) with a
 * deterministic virtual clock so probe waves, BYOK batch cohorts, cooldown
 * gates, foreground quiet windows, chain keeps, and async queue-gated resumes
 * are recorded verbatim from `queue.healthSummary()`.
 */
class ModelQueueTraceHarness {
  readonly queue: ModelQueue;
  readonly endpoint: ModelEndpoint = {
    computerId: "runner-local",
    runtimeType: "pi",
    model: "localmodels/qwen",
  };
  readonly strategy: QueueStrategy;
  readonly steps: RunnerLifecycleTraceStep[] = [];

  #nowMs = 1_000_000;
  #gwLastEpoch = 0;
  #connEpoch = 0;
  #connPhase: ConnPhase = "offline";
  #staleConnClosing = false;
  #daemonBoot = 1;
  #daemonLedger: DaemonLedgerState = "none";
  #daemonExecCount = 0;
  #gwOpState: GwOpState = "none";
  #gwOpAccepted = false;
  #gwOpEpoch = 0;
  #gwOpPhase: GwOpPhase = "running";
  #opLeaseState: OpLeaseState = "none";
  #opLease: ModelLease | undefined;
  #liveWaiter: LiveWaiterState = "none";
  #liveLease: ModelLease | undefined;
  #liveWaiterPromise: Promise<ModelLease> | undefined;
  #bgLeases: Array<{
    readonly lease: ModelLease;
    readonly chain?: AbortController;
    readonly batchKey?: string;
    readonly startedAt: number;
  }> = [];
  #bgPendingPromises: Array<Promise<ModelLease>> = [];
  #gateState: GateState = "none";
  #gateHalfOpenHolder: "none" | "op" | "live" | "bg" = "none";
  #fgQuiet = false;
  #chainKept = false;
  #keptChain: AbortController | undefined;
  #seqCounter = 0;

  constructor(
    strategy: QueueStrategy,
    options: { botDesiredConcurrency?: number } = {},
  ) {
    this.strategy = strategy;
    const range: ConcurrencyRange =
      strategy === "latency"
        ? { initial: 1, max: 2 }
        : strategy === "batch_tps"
          ? { initial: 1, max: 2, strategy: "batch_tps" }
          : strategy === "pinned_local"
            ? { initial: 1, max: 1, pinned: true }
            : { initial: 0, max: 0, passthrough: true };
    const fgHoldMs =
      strategy === "latency" || strategy === "pinned_local"
        ? CONSTRAINED_LOCAL_FOREGROUND_QUIET_MS
        : 0;
    this.queue = new ModelQueue(
      () => range,
      () => this.#nowMs,
      undefined,
      undefined,
      () => true,
      () => fgHoldMs,
      undefined,
      options.botDesiredConcurrency,
    );
  }

  #lane() {
    return this.queue.healthSummary("runner-local").lanes[0];
  }

  get opLeaseState(): OpLeaseState {
    return this.#opLeaseState;
  }

  get gwOpState(): GwOpState {
    return this.#gwOpState;
  }

  get gwOpPhase(): GwOpPhase {
    return this.#gwOpPhase;
  }

  get liveWaiter(): LiveWaiterState {
    return this.#liveWaiter;
  }

  get bgCount(): number {
    return this.#bgLeases.length;
  }

  get gateState(): GateState {
    return this.#gateState;
  }

  get fgQuiet(): boolean {
    return this.#fgQuiet;
  }

  get chainKept(): boolean {
    return this.#chainKept;
  }

  get isProbing(): boolean {
    return this.#lane()?.probing_concurrency != null;
  }

  get keptChain(): AbortController | undefined {
    return this.#chainKept ? this.#keptChain : undefined;
  }

  record(action: string, outcome?: StepOutcomeFields): void {
    const lane = this.#lane();
    const qActive = lane?.active_leases ?? 0;
    const qSuspended = lane?.suspended_leases ?? 0;
    const bgProbeActive = this.#bgLeases.length;
    const qActiveNonBg = Math.max(0, qActive - bgProbeActive);
    const qProbing = lane?.probing_concurrency != null;

    const quietRemainingMs = lane?.quiet_window_remaining_ms ?? 0;
    const fgQuiet =
      this.strategy === "latency" || this.strategy === "pinned_local"
        ? quietRemainingMs > CHAIN_NEXT_STEP_MS
        : false;
    const chainKept =
      this.strategy !== "passthrough" &&
      quietRemainingMs > 0 &&
      quietRemainingMs <= CHAIN_NEXT_STEP_MS;
    this.#fgQuiet = fgQuiet;
    this.#chainKept = chainKept;
    if (!chainKept) {
      this.#keptChain = undefined;
    }

    this.steps.push({
      action,
      qStrategy: this.strategy,
      gwLastEpoch: this.#gwLastEpoch,
      connEpoch: this.#connEpoch,
      connPhase: this.#connPhase,
      staleConnClosing: this.#staleConnClosing,
      daemonBoot: this.#daemonBoot,
      daemonLedger: this.#daemonLedger,
      daemonExecCount: this.#daemonExecCount,
      execAfterAccept: false,
      gwOpState: this.#gwOpState,
      gwOpAccepted: this.#gwOpAccepted,
      gwOpEpoch: this.#gwOpEpoch,
      gwOpPhase: this.#gwOpPhase,
      opLeaseState: this.#opLeaseState,
      qActive,
      qSuspended,
      qActiveNonBg,
      qProbing,
      gateState: this.#gateState,
      chainKept,
      fgQuiet,
      bgProbeActive,
      liveWaiter: this.#liveWaiter,
      liveWorkKilledByStaleDisconnect: false,
      opRecoveryPhase: "idle",
      opRecoveryCount: 0,
      opRecoveryEpoch: 0,
      ...(outcome ?? {}),
    });
  }

  connectAndReconcile(): void {
    const nextEpoch = this.#gwLastEpoch + 1;
    this.#gwLastEpoch = nextEpoch;
    this.#connEpoch = nextEpoch;
    this.#connPhase = "reconciling";
    this.record("ConnectFresh");
    this.#connPhase = "ready";
    this.record("ReconcileComplete");
  }

  async reconnectAndReconcile(): Promise<void> {
    const nextEpoch = this.#gwLastEpoch + 1;
    this.#gwLastEpoch = nextEpoch;
    this.#connEpoch = nextEpoch;
    this.#connPhase = "reconciling";
    this.record("ConnectFresh");
    this.#connPhase = "ready";
    if (
      this.#opLease &&
      this.#gwOpState === "running" &&
      this.#gwOpPhase === "running" &&
      this.#opLeaseState === "suspended"
    ) {
      let settled = false;
      const p = this.#opLease.resume().then(
        () => {
          settled = true;
          this.#opLeaseState = "active";
          if (
            this.#gateState === "half_open" &&
            this.#gateHalfOpenHolder === "none"
          ) {
            this.#gateHalfOpenHolder = "op";
          }
        },
        () => undefined,
      );
      void p;
      await flushMicrotasks();
      if (!settled) {
        this.#opLeaseState = "resuming";
      }
      await this.#checkLiveWaiterAdmitted();
    }
    this.record("ReconcileComplete");
    if (this.#gwOpState === "running") {
      this.record("DaemonHandleStart");
    }
  }

  async startOpAndAccept(): Promise<void> {
    const ac = new AbortController();
    const lease = await this.queue.acquire(
      this.endpoint,
      {
        priority: runPriorities.chat,
        kind: "chat",
        key: `op-${++this.#seqCounter}`,
      },
      ac.signal,
    );
    this.#opLease = lease;
    this.#gwOpState = "running";
    this.#gwOpAccepted = false;
    this.#gwOpEpoch = this.#connEpoch;
    this.#gwOpPhase = "running";
    this.#opLeaseState = "active";
    if (
      this.#gateState === "half_open" &&
      this.#gateHalfOpenHolder === "none"
    ) {
      this.#gateHalfOpenHolder = "op";
    }
    this.record("GatewayStartOp");

    this.#daemonLedger = "running";
    this.#daemonExecCount = 1;
    this.record("DaemonHandleStart");

    this.#gwOpAccepted = true;
    this.record("DeliverAccepted");
  }

  async suspendOp(): Promise<void> {
    if (!this.#opLease) throw new Error("Expected op lease");
    this.#gwOpPhase = "waiting_background";
    this.#opLeaseState = "suspended";
    if (this.#gateHalfOpenHolder === "op") {
      this.#gateHalfOpenHolder = "none";
    }
    this.#opLease.suspend();
    await flushMicrotasks();
    await this.#checkLiveWaiterAdmitted();
    this.record("DeliverBgWaiting");
  }

  async resumeOp(): Promise<void> {
    if (!this.#opLease) throw new Error("Expected op lease");
    this.#gwOpPhase = "running";
    let settled = false;
    const p = this.#opLease.resume().then(
      () => {
        settled = true;
        this.#opLeaseState = "active";
        if (
          this.#gateState === "half_open" &&
          this.#gateHalfOpenHolder === "none"
        ) {
          this.#gateHalfOpenHolder = "op";
        }
      },
      () => undefined,
    );
    void p;
    await flushMicrotasks();
    if (!settled) {
      this.#opLeaseState = "resuming";
    }
    await this.#checkLiveWaiterAdmitted();
    this.record("DeliverBgResumed");
  }

  async finishOp(succeeded = true): Promise<void> {
    if (!this.#opLease) throw new Error("Expected op lease");
    if (this.#daemonLedger === "running") {
      this.#daemonLedger = "terminal";
      this.record("DaemonCompleteOp");
    }
    const outcome = succeeded ? "operation.completed" : "operation.failed";
    this.#opLease.release({ outcome });
    this.#opLease = undefined;
    this.#gwOpState = "retired";
    this.#opLeaseState = "none";
    if (this.#gateHalfOpenHolder === "op") {
      if (succeeded) this.#gateState = "none";
      this.#gateHalfOpenHolder = "none";
    }
    await flushMicrotasks();
    await this.#checkLiveWaiterAdmitted();
    this.record("DeliverTerminal", { opSucceeded: succeeded });
  }

  async queueLiveWaiter(): Promise<void> {
    const ac = new AbortController();
    let settled = false;
    const promise = this.queue.acquire(
      this.endpoint,
      {
        priority: runPriorities.chat,
        kind: "chat",
        key: `live-${++this.#seqCounter}`,
      },
      ac.signal,
    );
    this.#liveWaiterPromise = promise;
    void promise.then(
      (lease) => {
        settled = true;
        this.#liveLease = lease;
        this.#liveWaiter = "admitted";
        if (
          this.#gateState === "half_open" &&
          this.#gateHalfOpenHolder === "none"
        ) {
          this.#gateHalfOpenHolder = "live";
        }
      },
      () => {
        if (this.#liveWaiter === "waiting") {
          this.#liveWaiter = "none";
        }
      },
    );
    await flushMicrotasks();
    if (!settled) {
      this.#liveWaiter = "waiting";
    }
    this.record("QueueLiveWaiter");
  }

  async #checkLiveWaiterAdmitted(): Promise<void> {
    if (this.#liveWaiter !== "waiting" || !this.#liveWaiterPromise) return;
    await flushMicrotasks();
  }

  async releaseLiveWaiter(succeeded = true): Promise<void> {
    if (!this.#liveLease) throw new Error("Expected admitted live waiter");
    this.#liveLease.release({ outcome: succeeded ? "completed" : "failed" });
    this.#liveLease = undefined;
    this.#liveWaiter = "none";
    this.#liveWaiterPromise = undefined;
    if (this.#gateHalfOpenHolder === "live") {
      if (succeeded) this.#gateState = "none";
      this.#gateHalfOpenHolder = "none";
    }
    await flushMicrotasks();
    this.record("ReleaseLiveWaiter", { liveSucceeded: succeeded });
  }

  async startBackgroundCall(
    options: {
      chain?: AbortController;
      batchKey?: string;
      botId?: string;
    } = {},
  ): Promise<void> {
    const ac = new AbortController();
    const lease = await this.queue.acquire(
      this.endpoint,
      {
        priority: modelCallPolicies.memory.priority,
        kind: "memory",
        key: `bg-${++this.#seqCounter}`,
        ...(options.chain ? { chain: options.chain.signal } : {}),
        ...(options.batchKey ? { batchKey: options.batchKey } : {}),
        ...(options.botId ? { botId: options.botId } : {}),
      },
      ac.signal,
    );
    this.#bgLeases.push({
      lease,
      chain: options.chain,
      batchKey: options.batchKey,
      startedAt: this.#nowMs,
    });
    this.#chainKept = false;
    if (
      this.#gateState === "half_open" &&
      this.#gateHalfOpenHolder === "none"
    ) {
      this.#gateHalfOpenHolder = "bg";
    }
    this.record("StartBackgroundCall");
  }

  /**
   * Acquires a second background call while 1 is active to trigger a full
   * 2-call `latency` probe wave (`StartBackgroundProbe`) or `batch_tps` trial
   * cohort (`StartBatchCohortTrial`).
   */
  async startBackgroundProbeOrCohort(
    kind: "latency_wave" | "batch_trial",
    batchKey?: string,
  ): Promise<void> {
    const ac = new AbortController();
    const lease = await this.queue.acquire(
      this.endpoint,
      {
        priority: modelCallPolicies.memory.priority,
        kind: "memory",
        key: `probe-${++this.#seqCounter}`,
        ...(batchKey ? { batchKey } : {}),
      },
      ac.signal,
    );
    this.#bgLeases.push({
      lease,
      batchKey,
      startedAt: this.#nowMs,
    });
    this.#chainKept = false;
    expect(this.isProbing).toBe(true);
    this.record(
      kind === "latency_wave"
        ? "StartBackgroundProbe"
        : "StartBatchCohortTrial",
    );
  }

  /**
   * Uses `botDesiredConcurrency = 1` with two waiters sharing `botId: "bot-a"`
   * so `#prepareProbe` opens a 2-slot probe wave while `#drain` can admit only
   * 1 lease (`probeWave.filled = false` -> `StartBackgroundProbePartial`), then
   * admits a second call on `botId: "bot-b"` (`FillBackgroundProbeWave`).
   */
  async startPartialLatencyProbeThenFill(): Promise<void> {
    const ac1 = new AbortController();
    const ac2 = new AbortController();
    // Pause briefly to enqueue two bot-a waiters simultaneously before draining.
    this.queue.pause(this.endpoint);
    const p1 = this.queue.acquire(
      this.endpoint,
      {
        priority: modelCallPolicies.memory.priority,
        kind: "memory",
        key: `partial-1-${++this.#seqCounter}`,
        botId: "bot-a",
      },
      ac1.signal,
    );
    const p2 = this.queue.acquire(
      this.endpoint,
      {
        priority: modelCallPolicies.memory.priority,
        kind: "memory",
        key: `partial-2-${++this.#seqCounter}`,
        botId: "bot-a",
      },
      ac2.signal,
    );
    this.#bgPendingPromises.push(p2);
    void p2.catch(() => undefined);

    this.queue.resume(this.endpoint);
    const lease1 = await p1;
    await flushMicrotasks();
    this.#bgLeases.push({ lease: lease1, startedAt: this.#nowMs });
    this.#chainKept = false;
    expect(this.isProbing).toBe(true);
    expect(this.#lane()?.active_leases).toBe(1);
    this.record("StartBackgroundProbePartial");

    // Cancel the bot-a queued waiter and admit bot-b into the unfilled wave.
    ac2.abort(new Error("replaced by bot-b"));
    await flushMicrotasks();
    const lease2 = await this.queue.acquire(
      this.endpoint,
      {
        priority: modelCallPolicies.memory.priority,
        kind: "memory",
        key: `fill-${++this.#seqCounter}`,
        botId: "bot-b",
      },
      new AbortController().signal,
    );
    this.#bgLeases.push({ lease: lease2, startedAt: this.#nowMs });
    expect(this.#lane()?.active_leases).toBe(2);
    this.record("FillBackgroundProbeWave");
  }

  /**
   * Records a baseline `batch_tps` 1-slot cohort (2 sequential calls) using
   * `pause`/`resume` between call 1 release and call 2 admission so every
   * recorded state snapshot matches `queue.healthSummary()` with zero hidden steps.
   */
  async recordBatchTpsBaseline(batchKey: string): Promise<void> {
    await this.startBackgroundCall({ batchKey });
    // Enqueue call 2 so `#prepareProbe` creates the baseline cohort.
    const ac2 = new AbortController();
    let lease2: ModelLease | undefined;
    const p2 = this.queue.acquire(
      this.endpoint,
      {
        priority: modelCallPolicies.memory.priority,
        kind: "memory",
        key: `baseline-2-${++this.#seqCounter}`,
        batchKey,
      },
      ac2.signal,
    );
    void p2.then((l) => {
      lease2 = l;
    });
    await flushMicrotasks();
    expect(lease2).toBeUndefined();

    // Pause before releasing call 1 so qActive genuinely drops to 0 before call 2 starts.
    this.queue.pause(this.endpoint);
    this.#nowMs += 200;
    this.queue.observe(
      this.endpoint,
      {
        type: "latency",
        source: "call",
        latencyMs: 200,
        endedMsAgo: 0,
        workTokens: 2_000,
        inputTokens: 500,
        outputTokens: 64,
        batchKey,
      },
      { deferDrain: true },
    );
    await this.finishBackgroundCall({ succeeded: true });

    // Resume to admit call 2 into the baseline cohort.
    this.queue.resume(this.endpoint);
    const admitted2 = await p2;
    this.#bgLeases.push({
      lease: admitted2,
      batchKey,
      startedAt: this.#nowMs,
    });
    this.record("StartBackgroundCall");

    this.#nowMs += 200;
    this.queue.observe(
      this.endpoint,
      {
        type: "latency",
        source: "call",
        latencyMs: 200,
        endedMsAgo: 0,
        workTokens: 2_000,
        inputTokens: 500,
        outputTokens: 64,
        batchKey,
      },
      { deferDrain: true },
    );
    await this.finishBackgroundCall({ succeeded: true });
  }

  /**
   * Records 3 lone `"call"` latency baseline samples as real
   * `StartBackgroundCall` -> `FinishBackgroundProbe` cycles.
   */
  async recordLatencyBaseline(): Promise<void> {
    for (let k = 0; k < 3; k += 1) {
      await this.startBackgroundCall();
      this.#nowMs += 500;
      this.queue.observe(
        this.endpoint,
        {
          type: "latency",
          source: "call",
          latencyMs: 500,
          endedMsAgo: 0,
          workTokens: 4_000,
        },
        { deferDrain: true },
      );
      await this.finishBackgroundCall({ succeeded: true });
    }
  }

  observeSlowProbeEnd(): void {
    this.#nowMs += 4_000;
    this.queue.observe(
      this.endpoint,
      {
        type: "latency",
        source: "call",
        latencyMs: 4_000,
        endedMsAgo: 0,
        workTokens: 4_000,
      },
      { deferDrain: true },
    );
    expect(this.isProbing).toBe(false);
    this.record("ObserveEndProbe");
  }

  observeByokOverload(): void {
    this.queue.observe(this.endpoint, {
      type: "overload",
      reason: "rate_limit",
    });
    this.#gateState = "cooldown";
    this.#gateHalfOpenHolder = "none";
    this.#chainKept = false;
    expect(this.isProbing).toBe(false);
    this.record("ObserveByokOverload");
  }

  async expireGateCooldown(): Promise<void> {
    this.#nowMs += 5_100;
    this.#gateState = "half_open";
    await vi.advanceTimersByTimeAsync(5_100);
    // Refresh triggers `#drain` even if no timer was scheduled when waiting was empty.
    this.queue.refreshEndpoint(this.endpoint);
    await flushMicrotasks();
    this.record("GateCooldownExpire");
  }

  async finishBackgroundCall(
    options: { succeeded?: boolean; observeBatchTps?: boolean } = {},
  ): Promise<void> {
    const succeeded = options.succeeded ?? true;
    const item = this.#bgLeases.shift();
    if (!item) throw new Error("Expected active background lease");
    if (options.observeBatchTps && item.batchKey) {
      this.#nowMs += 150;
      this.queue.observe(
        this.endpoint,
        {
          type: "latency",
          source: "call",
          latencyMs: 150,
          endedMsAgo: 0,
          workTokens: 2_000,
          inputTokens: 500,
          outputTokens: 64,
          batchKey: item.batchKey,
        },
        { deferDrain: true },
      );
    }
    const isChainCall = item.chain !== undefined && !item.chain.signal.aborted;
    item.lease.release({ outcome: succeeded ? "completed" : "failed" });
    if (this.#gateHalfOpenHolder === "bg") {
      if (succeeded) this.#gateState = "none";
      this.#gateHalfOpenHolder = "none";
    }
    await flushMicrotasks();
    this.record("FinishBackgroundProbe", {
      bgSucceeded: succeeded,
      isChainCall,
    });
    this.#keptChain = this.#chainKept && isChainCall ? item.chain : undefined;
  }

  async expireChainKeep(): Promise<void> {
    this.#nowMs += CHAIN_NEXT_STEP_MS + 100;
    await vi.advanceTimersByTimeAsync(CHAIN_NEXT_STEP_MS + 100);
    await flushMicrotasks();
    this.#chainKept = false;
    this.record("ChainKeepExpire");
  }

  async expireFgQuiet(): Promise<void> {
    this.#nowMs += CONSTRAINED_LOCAL_FOREGROUND_QUIET_MS + 100;
    await vi.advanceTimersByTimeAsync(
      CONSTRAINED_LOCAL_FOREGROUND_QUIET_MS + 100,
    );
    await flushMicrotasks();
    this.#fgQuiet = false;
    this.record("FgQuietExpire");
  }

  async connectionDrop(): Promise<void> {
    for (const bg of this.#bgLeases.splice(0)) {
      bg.lease.release({ outcome: "cancelled" });
    }
    this.queue.rejectWaiters(
      this.endpoint.computerId,
      new Error("disconnected"),
    );
    await flushMicrotasks();
    this.#connPhase = "offline";
    if (this.#opLeaseState === "resuming") {
      this.#opLeaseState = "suspended";
    }
    if (this.#liveWaiter === "waiting") {
      this.#liveWaiter = "none";
      this.#liveWaiterPromise = undefined;
    }
    this.#gateState = "none";
    this.#gateHalfOpenHolder = "none";
    this.#chainKept = false;
    this.#fgQuiet = false;
    this.record("ConnectionDrop");
  }

  markQuiescent(): void {
    this.record("Quiescent");
  }

  cleanup(): void {
    for (const bg of this.#bgLeases.splice(0)) {
      bg.lease.release({ outcome: "cancelled" });
    }
    this.#liveLease?.release({ outcome: "cancelled" });
    this.#liveLease = undefined;
    this.#opLease?.release({ outcome: "cancelled" });
    this.#opLease = undefined;
    this.queue.rejectWaiters(this.endpoint.computerId, new Error("cleanup"));
  }
}

describe("runner-operation-lifecycle real-code crosscheck trace recorder", () => {
  const recordedTraces = new Map<string, RecordedTrace>();

  afterAll(async () => {
    const outDir = process.env.LINGER_FORMAL_CROSSCHECK_DIR;
    if (outDir && recordedTraces.size > 0) {
      await fs.mkdir(outDir, { recursive: true });
      for (const trace of recordedTraces.values()) {
        const jsonl = `${trace.steps.map((step) => JSON.stringify(step)).join("\n")}\n`;
        await fs.writeFile(
          path.join(outDir, `${trace.name}.jsonl`),
          jsonl,
          "utf8",
        );
      }
    }
  });

  async function recordGatewayScenario(
    name: string,
    options: GatewayHarnessOptions,
    run: (h: RunnerGatewayTraceHarness) => Promise<void>,
  ): Promise<void> {
    const h = new RunnerGatewayTraceHarness(options);
    try {
      await run(h);
      assertLifecycleInvariants(name, h.steps);
      recordedTraces.set(name, { name, steps: [...h.steps] });
    } finally {
      h.close();
    }
  }

  async function recordQueueScenario(
    name: string,
    strategy: QueueStrategy,
    run: (h: ModelQueueTraceHarness) => Promise<void>,
    options: { botDesiredConcurrency?: number } = {},
  ): Promise<void> {
    vi.useFakeTimers();
    const h = new ModelQueueTraceHarness(strategy, options);
    try {
      await run(h);
      assertLifecycleInvariants(name, h.steps);
      recordedTraces.set(name, { name, steps: [...h.steps] });
    } finally {
      h.cleanup();
      vi.useRealTimers();
    }
  }

  it("records 20 deterministic RunnerGateway + Daemon + Antigravity traces", async () => {
    await recordGatewayScenario(
      "01-passthrough-connect-start-accept-complete",
      { strategy: "passthrough" },
      async (h) => {
        await h.connect();
        await h.startOperation();
        h.daemonHandleLatestStart();
        await h.deliverAccepted();
        h.daemonCompleteOp();
        await h.deliverTerminal("completed");
        h.markQuiescent();
      },
    );

    await recordGatewayScenario(
      "02-pinned-local-start-accept-complete-fg-quiet-expire",
      { strategy: "pinned_local" },
      async (h) => {
        await h.connect();
        await h.startOperation();
        h.daemonHandleLatestStart();
        await h.deliverAccepted();
        h.daemonCompleteOp();
        await h.deliverTerminal("completed");
        await h.expireFgQuiet();
        h.markQuiescent();
      },
    );

    await recordGatewayScenario(
      "03-latency-local-start-accept-complete-fg-quiet-expire",
      { strategy: "latency" },
      async (h) => {
        await h.connect();
        await h.startOperation();
        h.daemonHandleLatestStart();
        await h.deliverAccepted();
        h.daemonCompleteOp();
        await h.deliverTerminal("completed");
        await h.expireFgQuiet();
        h.markQuiescent();
      },
    );

    await recordGatewayScenario(
      "04-passthrough-daemon-drain-reject-start",
      { strategy: "passthrough" },
      async (h) => {
        await h.connect();
        await h.startOperation();
        h.daemonDrainRejectLatestStart();
        await h.deliverTerminal("drain_rejected");
        h.markQuiescent();
      },
    );

    await recordGatewayScenario(
      "05-pinned-local-cancel-timeout-releases-lease-and-wakes-waiter",
      { strategy: "pinned_local", operationCancelTimeoutMs: 10 },
      async (h) => {
        await h.connect();
        await h.startOperation();
        h.daemonHandleLatestStart();
        await h.deliverAccepted();
        await h.queueLiveWaiter();
        await h.cancelTimeout();
        await h.releaseLiveWaiter();
        await h.expireFgQuiet();
        h.daemonCompleteOp();
        await h.deliverTerminal("completed");
        h.markQuiescent();
      },
    );

    await recordGatewayScenario(
      "06-pinned-local-bg-waiting-admits-live-waiter-then-bg-resumed-queues",
      { strategy: "pinned_local" },
      async (h) => {
        await h.connect();
        await h.startOperation();
        h.daemonHandleLatestStart();
        await h.deliverAccepted();
        await h.queueLiveWaiter();
        await h.deliverBgWaiting();
        await h.deliverBgResumed();
        await h.releaseLiveWaiter();
        h.daemonCompleteOp();
        await h.deliverTerminal("completed");
        await h.expireFgQuiet();
        h.markQuiescent();
      },
    );

    await recordGatewayScenario(
      "07-passthrough-bg-waiting-and-immediate-resume-with-live-waiter",
      { strategy: "passthrough" },
      async (h) => {
        await h.connect();
        await h.startOperation();
        h.daemonHandleLatestStart();
        await h.deliverAccepted();
        await h.queueLiveWaiter();
        await h.deliverBgWaiting();
        await h.deliverBgResumed();
        await h.releaseLiveWaiter();
        h.daemonCompleteOp();
        await h.deliverTerminal("completed");
        h.markQuiescent();
      },
    );

    await recordGatewayScenario(
      "08-reconnect-same-daemon-preserves-running-op",
      { strategy: "passthrough" },
      async (h) => {
        await h.connect();
        await h.startOperation();
        h.daemonHandleLatestStart();
        await h.deliverAccepted();
        await h.disconnectCurrent();
        await h.connect();
        h.daemonHandleLatestStart();
        h.daemonCompleteOp();
        await h.deliverTerminal("completed");
        h.markQuiescent();
      },
    );

    await recordGatewayScenario(
      "09-daemon-crash-restart-after-accept-stale-epoch-rejected",
      { strategy: "passthrough" },
      async (h) => {
        await h.connect();
        await h.startOperation();
        h.daemonHandleLatestStart();
        await h.deliverAccepted();
        await h.daemonCrashRestart();
        await h.connect();
        h.daemonHandleLatestStart();
        await h.deliverTerminal("stale_epoch_failed");
        h.markQuiescent();
      },
    );

    await recordGatewayScenario(
      "10-daemon-crash-restart-before-accept-stale-epoch-rejected",
      { strategy: "passthrough" },
      async (h) => {
        await h.connect();
        await h.startOperation();
        h.daemonHandleLatestStart();
        await h.daemonCrashRestart();
        await h.connect();
        h.daemonHandleLatestStart();
        await h.deliverTerminal("stale_epoch_failed");
        h.markQuiescent();
      },
    );

    await recordGatewayScenario(
      "11-reconnect-host-restart-abandons-unretained-op",
      { strategy: "pinned_local" },
      async (h) => {
        await h.connect();
        await h.startOperation();
        h.daemonHandleLatestStart();
        await h.deliverAccepted();
        await h.daemonCrashRestart();
        await h.connectAndAbandonHostRestart();
        h.markQuiescent();
      },
    );

    await recordGatewayScenario(
      "12-replace-connection-and-stale-disconnect-isolation",
      { strategy: "passthrough" },
      async (h) => {
        await h.connect();
        await h.startOperation();
        h.daemonHandleLatestStart();
        await h.deliverAccepted();
        await h.connect();
        h.daemonHandleLatestStart();
        await h.queueLiveWaiter();
        await h.fireStaleDisconnect();
        await h.releaseLiveWaiter();
        h.daemonCompleteOp();
        await h.deliverTerminal("completed");
        h.markQuiescent();
      },
    );

    await recordGatewayScenario(
      "13-replace-connection-retries-suspended-running-op-resume",
      { strategy: "pinned_local" },
      async (h) => {
        await h.connect();
        await h.startOperation();
        h.daemonHandleLatestStart();
        await h.deliverAccepted();
        await h.queueLiveWaiter();
        await h.deliverBgWaiting();
        await h.deliverBgResumed();
        await h.connect();
        h.daemonHandleLatestStart();
        await h.fireStaleDisconnect();
        await h.releaseLiveWaiter();
        h.daemonCompleteOp();
        await h.deliverTerminal("completed");
        await h.expireFgQuiet();
        h.markQuiescent();
      },
    );

    await recordGatewayScenario(
      "14-antigravity-preflight-recovery-consumes-shared-budget",
      { strategy: "passthrough", runtime: "antigravity" },
      async (h) => {
        await h.connect({ degradedAntigravity: true });
        await h.runAntigravityPreflightRecovery();
        await h.startOperation({ budget: h.antigravityBudget });
        h.daemonHandleLatestStart();
        await h.deliverAccepted();
        h.daemonCompleteOp();
        await h.deliverTerminal("completed");
        h.markQuiescent();
      },
    );

    await recordGatewayScenario(
      "15-antigravity-startop-recovery-succeeds-and-dispatches-same-epoch",
      { strategy: "passthrough", runtime: "antigravity" },
      async (h) => {
        await h.connect({ degradedAntigravity: true });
        await h.runAntigravityStartOpRecovery("succeed_and_dispatch");
        h.daemonHandleLatestStart();
        await h.deliverAccepted();
        h.daemonCompleteOp();
        await h.deliverTerminal("completed");
        h.markQuiescent();
      },
    );

    await recordGatewayScenario(
      "16-antigravity-startop-recovery-aborts-unchanged-account",
      { strategy: "passthrough", runtime: "antigravity" },
      async (h) => {
        await h.connect({ degradedAntigravity: true });
        await h.runAntigravityStartOpRecovery("abort_unchanged");
        h.markQuiescent();
      },
    );

    await recordGatewayScenario(
      "17-antigravity-startop-recovery-disconnect-aborts-retry",
      { strategy: "passthrough", runtime: "antigravity" },
      async (h) => {
        await h.connect({ degradedAntigravity: true });
        await h.runAntigravityStartOpRecovery("disconnect");
        h.markQuiescent();
      },
    );

    await recordGatewayScenario(
      "18-antigravity-startop-recovery-epoch-replaced-aborts-retry",
      { strategy: "passthrough", runtime: "antigravity" },
      async (h) => {
        await h.connect({ degradedAntigravity: true });
        await h.runAntigravityStartOpRecovery("replace");
        await h.reconcileComplete();
        await h.fireStaleDisconnect();
        h.markQuiescent();
      },
    );

    await recordGatewayScenario(
      "19-pinned-local-background-call-and-drop-cleanup",
      { strategy: "pinned_local" },
      async (h) => {
        await h.connect();
        await h.startBackgroundCall();
        await h.disconnectCurrent();
        await h.connect();
        h.markQuiescent();
      },
    );

    await recordGatewayScenario(
      "20-latency-background-call-complete-then-op",
      { strategy: "latency" },
      async (h) => {
        await h.connect();
        await h.startBackgroundCall();
        await h.finishBackgroundCall();
        await h.startOperation();
        h.daemonHandleLatestStart();
        await h.deliverAccepted();
        h.daemonCompleteOp();
        await h.deliverTerminal("completed");
        await h.expireFgQuiet();
        h.markQuiescent();
      },
    );

    expect(
      [...recordedTraces.keys()].filter((k) => Number(k.slice(0, 2)) <= 20),
    ).toHaveLength(20);
  });

  it("records 14 deterministic ModelQueue & AdaptiveLimit traces across all 4 strategies", async () => {
    await recordQueueScenario(
      "21-latency-full-probe-wave-drain",
      "latency",
      async (h) => {
        h.connectAndReconcile();
        await h.recordLatencyBaseline();
        await h.startBackgroundCall();
        await h.startBackgroundProbeOrCohort("latency_wave");
        await h.finishBackgroundCall({ succeeded: true });
        await h.finishBackgroundCall({ succeeded: true });
        h.markQuiescent();
      },
    );

    await recordQueueScenario(
      "22-latency-probe-observe-end-before-release",
      "latency",
      async (h) => {
        h.connectAndReconcile();
        await h.recordLatencyBaseline();
        await h.startBackgroundCall();
        await h.startBackgroundProbeOrCohort("latency_wave");
        h.observeSlowProbeEnd();
        await h.finishBackgroundCall({ succeeded: true });
        await h.finishBackgroundCall({ succeeded: true });
        h.markQuiescent();
      },
    );

    await recordQueueScenario(
      "23-latency-partial-probe-wave-then-fill",
      "latency",
      async (h) => {
        h.connectAndReconcile();
        await h.recordLatencyBaseline();
        await h.startPartialLatencyProbeThenFill();
        await h.finishBackgroundCall({ succeeded: true });
        await h.finishBackgroundCall({ succeeded: true });
        h.markQuiescent();
      },
      { botDesiredConcurrency: 1 },
    );

    await recordQueueScenario(
      "24-latency-probe-aborted-by-resuming-op",
      "latency",
      async (h) => {
        h.connectAndReconcile();
        await h.recordLatencyBaseline();
        await h.startOpAndAccept();
        await h.suspendOp();
        await h.startBackgroundCall();
        await h.startBackgroundProbeOrCohort("latency_wave");
        await h.resumeOp();
        await h.finishBackgroundCall({ succeeded: true });
        await h.finishBackgroundCall({ succeeded: true });
        await h.finishOp(true);
        await h.expireFgQuiet();
        h.markQuiescent();
      },
    );

    await recordQueueScenario(
      "25-latency-fg-quiet-blocks-probe-until-expire",
      "latency",
      async (h) => {
        h.connectAndReconcile();
        await h.recordLatencyBaseline();
        await h.startOpAndAccept();
        await h.finishOp(true);
        await h.expireFgQuiet();
        await h.startBackgroundCall();
        await h.startBackgroundProbeOrCohort("latency_wave");
        await h.finishBackgroundCall({ succeeded: true });
        await h.finishBackgroundCall({ succeeded: true });
        h.markQuiescent();
      },
    );

    await recordQueueScenario(
      "26-latency-chain-keep-and-expire",
      "latency",
      async (h) => {
        h.connectAndReconcile();
        const chain = new AbortController();
        await h.startBackgroundCall({ chain });
        await h.finishBackgroundCall({ succeeded: true });
        await h.expireChainKeep();
        h.markQuiescent();
      },
    );

    await recordQueueScenario(
      "27-batch-tps-trial-cohort-complete",
      "batch_tps",
      async (h) => {
        h.connectAndReconcile();
        await h.recordBatchTpsBaseline("mem");
        await h.startBackgroundCall({ batchKey: "mem" });
        await h.startBackgroundProbeOrCohort("batch_trial", "mem");
        await h.finishBackgroundCall({
          succeeded: true,
          observeBatchTps: true,
        });
        await h.finishBackgroundCall({
          succeeded: true,
          observeBatchTps: true,
        });
        h.markQuiescent();
      },
    );

    await recordQueueScenario(
      "28-batch-tps-overload-cooldown-half-open-bg-recovery",
      "batch_tps",
      async (h) => {
        h.connectAndReconcile();
        await h.recordBatchTpsBaseline("mem");
        await h.startBackgroundCall({ batchKey: "mem" });
        await h.startBackgroundProbeOrCohort("batch_trial", "mem");
        h.observeByokOverload();
        await h.finishBackgroundCall({ succeeded: false });
        await h.finishBackgroundCall({ succeeded: false });
        await h.expireGateCooldown();
        await h.startBackgroundCall({ batchKey: "mem" });
        await h.finishBackgroundCall({ succeeded: true });
        h.markQuiescent();
      },
    );

    await recordQueueScenario(
      "29-batch-tps-overload-cooldown-half-open-waiter-recovery",
      "batch_tps",
      async (h) => {
        h.connectAndReconcile();
        await h.startOpAndAccept();
        h.observeByokOverload();
        await h.queueLiveWaiter();
        await h.finishOp(false);
        await h.expireGateCooldown();
        await h.releaseLiveWaiter(true);
        h.markQuiescent();
      },
    );

    await recordQueueScenario(
      "30-batch-tps-suspended-op-resume-across-cooldown",
      "batch_tps",
      async (h) => {
        h.connectAndReconcile();
        await h.startOpAndAccept();
        await h.suspendOp();
        await h.startBackgroundCall({ batchKey: "mem" });
        h.observeByokOverload();
        await h.resumeOp();
        await h.finishBackgroundCall({ succeeded: false });
        await h.expireGateCooldown();
        await h.finishOp(true);
        h.markQuiescent();
      },
    );

    await recordQueueScenario(
      "31-pinned-local-no-probing-under-bg-load",
      "pinned_local",
      async (h) => {
        h.connectAndReconcile();
        const chain = new AbortController();
        await h.startBackgroundCall({ chain });
        await h.finishBackgroundCall({ succeeded: true });
        await h.expireChainKeep();
        await h.startOpAndAccept();
        await h.finishOp(true);
        await h.expireFgQuiet();
        h.markQuiescent();
      },
    );

    await recordQueueScenario(
      "32-passthrough-concurrent-op-live-waiter-and-bg-call",
      "passthrough",
      async (h) => {
        h.connectAndReconcile();
        await h.startOpAndAccept();
        await h.queueLiveWaiter();
        await h.startBackgroundCall();
        await h.suspendOp();
        await h.resumeOp();
        await h.finishBackgroundCall({ succeeded: true });
        await h.releaseLiveWaiter(true);
        await h.finishOp(true);
        h.markQuiescent();
      },
    );

    await recordQueueScenario(
      "33-latency-chain-kept-cleared-by-interactive-op-and-waiter",
      "latency",
      async (h) => {
        h.connectAndReconcile();

        // 1. Chain background call completes -> keeps chain warm place (`chainKept=true`).
        const chain1 = new AbortController();
        await h.startBackgroundCall({ chain: chain1 });
        await h.finishBackgroundCall({ succeeded: true });
        expect(h.chainKept).toBe(true);

        // Interactive op starts while chain warm place is held -> ModelPlaces.occupy clears chainKept.
        await h.startOpAndAccept();
        expect(h.chainKept).toBe(false);

        // 2. Suspend op, run a second chain call -> keeps chain warm place (`chainKept=true`).
        await h.suspendOp();
        const chain2 = new AbortController();
        await h.startBackgroundCall({ chain: chain2 });
        await h.finishBackgroundCall({ succeeded: true });
        expect(h.chainKept).toBe(true);

        // Second interactive waiter arrives while chain warm place is held -> admitted, clears chainKept.
        await h.queueLiveWaiter();
        expect(h.liveWaiter).toBe("admitted");
        expect(h.chainKept).toBe(false);
        await h.releaseLiveWaiter(false);

        // 3. Third chain call completes -> keeps chain warm place (`chainKept=true`).
        const chain3 = new AbortController();
        await h.startBackgroundCall({ chain: chain3 });
        await h.finishBackgroundCall({ succeeded: true });
        expect(h.chainKept).toBe(true);

        // Suspended op resumes while chain warm place is held -> admitted, clears chainKept.
        await h.resumeOp();
        expect(h.opLeaseState).toBe("active");
        expect(h.chainKept).toBe(false);

        await h.finishOp(true);
        await h.expireFgQuiet();
        h.markQuiescent();
      },
    );

    await recordQueueScenario(
      "34-batch-tps-chain-finish-with-waiting-interactive-clears-chain-keep",
      "batch_tps",
      async (h) => {
        h.connectAndReconcile();
        await h.startOpAndAccept();
        await h.suspendOp();

        // Chain background call runs while op resumes and queues behind it.
        const chain = new AbortController();
        await h.startBackgroundCall({ chain, batchKey: "mem" });
        await h.resumeOp();
        expect(h.opLeaseState).toBe("resuming");

        // Chain call completes with succeeded=true, isChainCall=true -> #drain immediately admits resuming op
        // and ModelPlaces.occupy clears the chain warm place so chainKept=false.
        await h.finishBackgroundCall({ succeeded: true });
        expect(h.opLeaseState).toBe("active");
        expect(h.chainKept).toBe(false);

        await h.finishOp(true);
        h.markQuiescent();
      },
    );

    expect(
      [...recordedTraces.keys()].filter(
        (k) => Number(k.slice(0, 2)) >= 21 && Number(k.slice(0, 2)) <= 34,
      ),
    ).toHaveLength(14);
  });

  it("records 12 deterministic seeded-random traces across all 4 ModelQueue strategies", async () => {
    const strategies: readonly QueueStrategy[] = [
      "latency",
      "batch_tps",
      "pinned_local",
      "passthrough",
    ];
    let traceIdx = 34;

    for (const strategy of strategies) {
      for (let variant = 1; variant <= 3; variant += 1) {
        traceIdx += 1;
        const seed = 20261250 + traceIdx;
        const rand = mulberry32(seed);
        const name = `${String(traceIdx).padStart(2, "0")}-seeded-${strategy.replace("_", "-")}-${variant}`;

        await recordQueueScenario(name, strategy, async (h) => {
          h.connectAndReconcile();
          if (strategy === "latency" && variant === 1) {
            await h.recordLatencyBaseline();
          } else if (strategy === "batch_tps" && variant === 1) {
            await h.recordBatchTpsBaseline("mem");
          }

          let opStarted = false;
          let droppedOnce = false;

          for (let step = 0; step < 10; step += 1) {
            const choices: Array<() => Promise<void>> = [];

            if (h.fgQuiet) {
              choices.push(() => h.expireFgQuiet());
            }
            if (h.chainKept) {
              choices.push(() => h.expireChainKeep());
            }
            if (h.gateState === "cooldown") {
              choices.push(() => h.expireGateCooldown());
            }

            if (
              !opStarted &&
              h.gwOpState === "none" &&
              (strategy === "passthrough" ||
                (h.bgCount === 0 &&
                  h.liveWaiter !== "admitted" &&
                  h.gateState === "none"))
            ) {
              choices.push(async () => {
                opStarted = true;
                await h.startOpAndAccept();
              });
            }

            if (h.gwOpState === "running") {
              if (h.gwOpPhase === "running" && h.opLeaseState === "active") {
                choices.push(() => h.suspendOp());
                choices.push(() => h.finishOp(rand() < 0.7));
              } else if (
                h.gwOpPhase === "waiting_background" &&
                h.opLeaseState === "suspended"
              ) {
                choices.push(() => h.resumeOp());
                choices.push(() => h.finishOp(rand() < 0.7));
              }
            }

            if (h.gwOpState !== "none" && h.liveWaiter === "none") {
              choices.push(() => h.queueLiveWaiter());
            }
            if (h.liveWaiter === "admitted") {
              choices.push(() => h.releaseLiveWaiter(rand() < 0.8));
            }

            if (
              !h.fgQuiet &&
              !h.isProbing &&
              (strategy === "passthrough"
                ? h.bgCount < 1
                : h.bgCount === 0 &&
                  h.opLeaseState !== "active" &&
                  h.opLeaseState !== "resuming" &&
                  h.liveWaiter === "none" &&
                  h.gateState === "none")
            ) {
              choices.push(() => {
                const chain =
                  h.keptChain ??
                  (strategy !== "passthrough" && rand() < 0.4
                    ? new AbortController()
                    : undefined);
                return h.startBackgroundCall({
                  ...(strategy === "batch_tps" ? { batchKey: "mem" } : {}),
                  ...(chain ? { chain } : {}),
                });
              });
            }

            if (
              strategy === "latency" &&
              variant === 1 &&
              !h.fgQuiet &&
              !h.isProbing &&
              h.bgCount === 1 &&
              h.opLeaseState !== "active" &&
              h.opLeaseState !== "resuming" &&
              h.liveWaiter === "none"
            ) {
              choices.push(() =>
                h.startBackgroundProbeOrCohort("latency_wave"),
              );
            }

            if (
              strategy === "batch_tps" &&
              variant === 1 &&
              !h.fgQuiet &&
              !h.isProbing &&
              h.gateState === "none" &&
              h.bgCount === 1 &&
              h.opLeaseState !== "active" &&
              h.opLeaseState !== "resuming" &&
              h.liveWaiter === "none"
            ) {
              choices.push(() =>
                h.startBackgroundProbeOrCohort("batch_trial", "mem"),
              );
            }

            if (
              strategy === "batch_tps" &&
              h.gateState === "none" &&
              (h.bgCount > 0 ||
                h.opLeaseState === "active" ||
                h.liveWaiter === "admitted")
            ) {
              choices.push(async () => {
                h.observeByokOverload();
              });
            }

            if (h.bgCount > 0) {
              choices.push(() =>
                h.finishBackgroundCall({ succeeded: rand() < 0.8 }),
              );
            }

            if (!droppedOnce && step >= 4 && rand() < 0.2) {
              choices.push(async () => {
                droppedOnce = true;
                await h.connectionDrop();
                await h.reconnectAndReconcile();
              });
            }

            if (choices.length === 0) break;
            const pick = choices[Math.floor(rand() * choices.length)]!;
            await pick();
          }

          // Cleanly settle toward Quiescent.
          while (h.bgCount > 0) {
            await h.finishBackgroundCall({ succeeded: true });
          }
          if (h.gateState === "cooldown") {
            await h.expireGateCooldown();
          }
          if (h.liveWaiter === "admitted") {
            await h.releaseLiveWaiter(true);
          }
          if (h.gwOpState === "running") {
            await h.finishOp(true);
          }
          if (h.liveWaiter === "admitted") {
            await h.releaseLiveWaiter(true);
          }
          if (h.chainKept) {
            await h.expireChainKeep();
          }
          if (h.fgQuiet) {
            await h.expireFgQuiet();
          }
          if (h.liveWaiter === "none" && h.bgCount === 0) {
            h.markQuiescent();
          }
        });
      }
    }

    expect(recordedTraces.size).toBeGreaterThanOrEqual(46);
  });
});
