import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  AgentToDaemonEnvelope,
  OperationStart,
  RunnerHello,
  RuntimeDiagnostic,
} from "@linger/wire-contracts/runner-gateway/types";
import { createAgentManagerApplication } from "../../../src/agent/executor/application.js";
import { ExecutorRegistry } from "../../../src/agent/executor/registry.js";
import { createContextViewSessions } from "../../../src/agent/executor/activation.js";
import { createRuntimeStatusPublisher } from "../../../src/agent/executor/runtime-status.js";
import {
  encodeExecutionContextRef,
  type ExecutionContextRef,
} from "../../../src/agent/executor/context-ref.js";
import {
  TeamHubMcpContextResolverError,
  type McpContextResolver,
} from "../../../src/agent/executor/teamhub-context-resolvers.js";
import {
  TeamHubRuntimeStateError,
  type RuntimeContext,
  type TeamHubRuntimeStateClient,
} from "../../../src/agent/executor/teamhub-runtime-state-client.js";
import { createAgentContextHost } from "../../../src/agent/executor/workspace.js";
import { setAgentLogOptions } from "../../../src/agent/observability/agent-log.js";
import type { LocalRuntimeType } from "../../../src/agent/runner-gateway/local-computer-management.js";
import type { LocalMcpRelayRegistrar } from "../../../src/agent/runner-gateway/local-mcp-relay.js";
import type {
  RunnerGatewayConnection,
  RunnerGatewayPeer,
} from "../../../src/agent/runner-gateway/runner-gateway.js";
import {
  createTestRunnerGateway,
  testRegistryOf,
} from "../test-support/runner-gateway.js";
import { testRunnerPlacement } from "../test-support/local-computer-registry.js";
import { event as runnerOperationEvent } from "../runner-gateway/runner-gateway-fixtures.js";
import {
  CURRENT_RUNNER_CAPABILITIES,
  currentRunnerIdentity,
} from "../test-support/runner-capabilities.js";
import { runtimeDiagnostics } from "../runner-gateway/runtime-diagnostics-fixture.js";
import { createInMemoryTeamHubRuntimeState } from "../test-support/teamhub-runtime-state-client.js";

type WireRunTerminal = Parameters<
  TeamHubRuntimeStateClient["finishRun"]
>[0]["terminal"];

const COMPUTER_ID = "runner-local";
const TENANT_ID = "tenant-acme";
const OWNER_ACTOR_ID = "actor-alice";
const GRANT_ID = "grant-owner";
const ANTIGRAVITY_MODEL = "gemini-2.5-pro";

type AntigravityDiagnosticState =
  | "ready"
  | "ready_empty_catalog"
  | "error"
  | "authentication_required";

interface RecordedOperationStart {
  readonly operationId: string;
  readonly contextKey: string;
  readonly runtimeType: LocalRuntimeType;
  readonly model?: string;
  readonly runId: string;
  readonly deliveredText: string;
}

interface RecordedResidencyWrite {
  readonly contextKey: string;
  readonly targetResidency: "active" | "suspended";
  readonly expectedRevision?: string;
}

interface StoredRunInput {
  readonly inputId: string;
  readonly sequence: string;
  readonly createdAtMs: number;
  readonly sourceKind: "inbox" | "trusted_turn" | "internal";
  readonly sourceInboxId?: string;
  readonly payload: {
    readonly messageId: string;
    readonly rawMessage: string;
    readonly segments: readonly [
      { readonly type: "text"; readonly content: string },
    ];
    readonly sourceInboxIds?: readonly string[];
  };
}

interface StoredRunState {
  readonly runId: string;
  readonly contextKey: string;
  status: "queued" | "running" | "succeeded" | "failed" | "canceled";
  attemptCount: number;
  claimId?: string;
  claimEpoch?: string;
  readonly claimable?: boolean;
  inputSequence: string;
  readonly createdAtMs: number;
  readonly initialInputIds: string[];
  readonly inputs: StoredRunInput[];
  readonly payload: StoredRunInput["payload"];
  terminal?: WireRunTerminal;
}

interface StoredSteerState {
  readonly groupId: string;
  readonly inputId: string;
  readonly contextKey: string;
  readonly sequence: string;
  readonly selection:
    | "trusted_inbox_notification"
    | "runtime_response"
    | "steer";
  readonly createdAtMs: number;
  settled: boolean;
  settledOutcome?: "applied" | "uncertain";
  enqueuedRunId?: string;
  readonly payload: {
    readonly messageId: string;
    readonly rawMessage: string;
    readonly segments: readonly [
      { readonly type: "text"; readonly content: string },
    ];
    readonly sourceInboxIds?: readonly string[];
  };
}

interface AgentSpec {
  readonly agentId: string;
  readonly roomId: string;
  readonly runtimeType: LocalRuntimeType;
  readonly model: string;
  readonly initialResidency: "active" | "suspended";
  readonly queuedRunId?: string;
  /** Steer left by an interrupted previous epoch (converted to queued Run by startEpoch). */
  readonly preRestartSteerGroupId?: string;
}

interface HarnessOptions {
  readonly initialAntigravityStatus?: AntigravityDiagnosticState;
  readonly mcpContextResolver?: McpContextResolver;
  readonly useRealStatusPublisher?: boolean;
  /** Simulated TeamHub wall-clock offset (ms) relative to node-services clock. */
  readonly clockSkewMs?: number;
  readonly onGetWorkState?: (
    contextKey: string,
    execute: () => ReturnType<TeamHubRuntimeStateClient["getWorkState"]>,
    signal?: AbortSignal,
  ) => ReturnType<TeamHubRuntimeStateClient["getWorkState"]>;
  readonly onGetSession?: (
    contextKey: string,
    execute: () => ReturnType<TeamHubRuntimeStateClient["getSession"]>,
    signal?: AbortSignal,
  ) => ReturnType<TeamHubRuntimeStateClient["getSession"]>;
  readonly onOpenStatus?: (
    body: Parameters<TeamHubRuntimeStateClient["openStatus"]>[0],
    execute: () => ReturnType<TeamHubRuntimeStateClient["openStatus"]>,
    signal?: AbortSignal,
  ) => ReturnType<TeamHubRuntimeStateClient["openStatus"]>;
  readonly onOfferPresentationEvents?: (
    body: Parameters<TeamHubRuntimeStateClient["offerPresentationEvents"]>[0],
    execute: () => ReturnType<
      TeamHubRuntimeStateClient["offerPresentationEvents"]
    >,
    signal?: AbortSignal,
  ) => ReturnType<TeamHubRuntimeStateClient["offerPresentationEvents"]>;
  readonly onClaimRun?: (
    body: Parameters<TeamHubRuntimeStateClient["claimRun"]>[0],
    execute: () => ReturnType<TeamHubRuntimeStateClient["claimRun"]>,
    signal?: AbortSignal,
  ) => ReturnType<TeamHubRuntimeStateClient["claimRun"]>;
  readonly onRequeueRun?: (
    body: Parameters<TeamHubRuntimeStateClient["requeueRun"]>[0],
    execute: () => ReturnType<TeamHubRuntimeStateClient["requeueRun"]>,
    signal?: AbortSignal,
  ) => ReturnType<TeamHubRuntimeStateClient["requeueRun"]>;
  readonly onFinishRun?: (
    body: Parameters<TeamHubRuntimeStateClient["finishRun"]>[0],
    execute: () => ReturnType<TeamHubRuntimeStateClient["finishRun"]>,
    signal?: AbortSignal,
  ) => ReturnType<TeamHubRuntimeStateClient["finishRun"]>;
  readonly onGetContext?: (
    contextKey: string,
    execute: () => ReturnType<TeamHubRuntimeStateClient["getContext"]>,
    signal?: AbortSignal,
  ) => ReturnType<TeamHubRuntimeStateClient["getContext"]>;
  readonly onSetContextResidency?: (
    body: Parameters<TeamHubRuntimeStateClient["setContextResidency"]>[0],
    execute: () => ReturnType<TeamHubRuntimeStateClient["setContextResidency"]>,
    signal?: AbortSignal,
  ) => ReturnType<TeamHubRuntimeStateClient["setContextResidency"]>;
  readonly onEnsureContext?: (
    body: Parameters<TeamHubRuntimeStateClient["ensureContext"]>[0],
    execute: () => ReturnType<TeamHubRuntimeStateClient["ensureContext"]>,
    signal?: AbortSignal,
  ) => ReturnType<TeamHubRuntimeStateClient["ensureContext"]>;
}

const makeDiagnostics = (options: {
  readonly codexReady: boolean;
  readonly antigravityStatus: AntigravityDiagnosticState;
  readonly piReady?: boolean;
}): RunnerHello["runtime_diagnostics"] => {
  const ready: RuntimeDiagnostic["type"][] = [];
  if (options.codexReady) ready.push("codex");
  if (
    options.antigravityStatus === "ready" ||
    options.antigravityStatus === "ready_empty_catalog"
  ) {
    ready.push("antigravity");
  }
  if (options.piReady) ready.push("pi");
  const [codex, claude, pi] = runtimeDiagnostics({ ready });
  const checkedAt = new Date(Date.now()).toISOString();
  if (options.antigravityStatus === "ready") {
    return [
      codex,
      claude,
      pi,
      {
        type: "antigravity",
        status: "ready",
        protocol: "acp",
        checked_at: checkedAt,
        models: [
          {
            id: ANTIGRAVITY_MODEL,
            label: "Gemini 2.5 Pro",
            allowed_reasoning_effort: [],
            link: "subscription",
          },
        ],
      },
    ];
  }
  if (options.antigravityStatus === "ready_empty_catalog") {
    return [
      codex,
      claude,
      pi,
      {
        type: "antigravity",
        status: "ready",
        protocol: "acp",
        checked_at: checkedAt,
        models: [],
      },
    ];
  }
  if (options.antigravityStatus === "authentication_required") {
    return [
      codex,
      claude,
      pi,
      {
        type: "antigravity",
        status: "authentication_required",
        protocol: "acp",
        checked_at: checkedAt,
        models: [],
        error: {
          code: "RUNTIME_AUTHENTICATION_REQUIRED",
          message: "Antigravity authentication is required",
        },
      },
    ];
  }
  return [
    codex,
    claude,
    pi,
    {
      type: "antigravity",
      status: "error",
      protocol: "acp",
      checked_at: checkedAt,
      models: [],
      error: {
        code: "RUNTIME_DIAGNOSTIC_FAILED",
        message: "Antigravity returned no selectable models",
      },
    },
  ];
};

const makeHello = (
  diagnostics: RunnerHello["runtime_diagnostics"],
): RunnerHello => ({
  type: "runner.hello",
  platform: "darwin",
  protocol_version: "2",
  daemon_version: "dev",
  ...currentRunnerIdentity(),
  capabilities: [...CURRENT_RUNNER_CAPABILITIES],
  runner_id: COMPUTER_ID,
  display_name: "Test Mac",
  connection_nonce: "nonce-issue-1999",
  sent_at: "2026-12-22T00:00:00.000Z",
  capacity: 8,
  runtimes: diagnostics
    .filter(
      ({ status }) =>
        status === "ready" || status === "authentication_required",
    )
    .map(({ type }) => type),
  runtime_diagnostics: diagnostics,
  workspace_grants: [
    {
      grant_id: GRANT_ID,
      tenant_id: TENANT_ID,
      label: "Linger workspace",
      mode: "workspace-write",
      scope: "owner",
    },
  ],
  agent_runners: [],
  active_operations: [],
});

const realSetTimeout = globalThis.setTimeout;

async function flushIO(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

async function waitUntil(
  condition: () => boolean | Promise<boolean>,
  description: string,
  timeoutMs = 5_000,
): Promise<void> {
  for (let i = 0; i < 40; i += 1) {
    if (await condition()) return;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  const maxPolls = Math.max(1, Math.ceil(timeoutMs / 10));
  for (let i = 0; i < maxPolls; i += 1) {
    if (await condition()) return;
    await new Promise<void>((resolve) => realSetTimeout(resolve, 10));
  }
  throw new Error(`Condition not met without timer advance: ${description}`);
}

function deferredSignal() {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

async function createIsolatedHarness(
  agents: readonly AgentSpec[],
  options?: HarnessOptions,
) {
  const root = await mkdtemp(path.join(os.tmpdir(), "linger-issue-1999-"));
  const logs: Array<{
    readonly level: string;
    readonly event: string;
    readonly fields: Record<string, unknown>;
  }> = [];
  vi.stubEnv("AGENT_LOG_LEVEL", "debug");
  setAgentLogOptions({ format: "json" });
  const captureLine = (...args: readonly unknown[]): void => {
    for (const arg of args) {
      if (typeof arg !== "string") continue;
      for (const line of arg.split("\n")) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const parsed = JSON.parse(trimmed) as {
            level?: string;
            event?: string;
            [key: string]: unknown;
          };
          if (parsed.event) {
            logs.push({
              level: parsed.level ?? "info",
              event: parsed.event,
              fields: parsed,
            });
          }
        } catch {
          // Ignore non-JSON lines.
        }
      }
    }
  };
  const logSpy = vi.spyOn(console, "log").mockImplementation(captureLine);
  const warnSpy = vi.spyOn(console, "warn").mockImplementation(captureLine);
  const errorSpy = vi.spyOn(console, "error").mockImplementation(captureLine);

  const baseState = createInMemoryTeamHubRuntimeState({
    epoch: "epoch-issue-1999",
  });
  const activeEpoch = baseState.client.epoch;
  let nextInputSequence = 1;
  const raceAbortSignal = <T>(
    operation: () => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> => {
    if (!signal) return operation();
    if (signal.aborted) {
      return Promise.reject(
        new TeamHubRuntimeStateError(
          null,
          "TeamHub Runtime State request aborted",
          undefined,
          true,
        ),
      );
    }
    return new Promise<T>((resolve, reject) => {
      const onAbort = () => {
        signal.removeEventListener("abort", onAbort);
        reject(
          new TeamHubRuntimeStateError(
            null,
            "TeamHub Runtime State request aborted",
            undefined,
            true,
          ),
        );
      };
      signal.addEventListener("abort", onAbort, { once: true });
      operation().then(
        (value) => {
          signal.removeEventListener("abort", onAbort);
          resolve(value);
        },
        (error: unknown) => {
          signal.removeEventListener("abort", onAbort);
          reject(error);
        },
      );
    });
  };
  const storedContexts = new Map<string, RuntimeContext>();
  let clockSkewMs = options?.clockSkewMs ?? 0;
  const teamhubNowMs = (): number => Date.now() + clockSkewMs;
  const bumpContextRevision = (contextKey: string): void => {
    const existing = storedContexts.get(contextKey);
    if (!existing) return;
    storedContexts.set(contextKey, {
      ...existing,
      state_revision: (BigInt(existing.state_revision) + 1n).toString(),
    });
  };
  const recordContextInput = (
    contextKey: string,
    sequence: string,
    options?: {
      readonly bumpRevision?: boolean;
      readonly activateContext?: boolean;
    },
  ): void => {
    const existing = storedContexts.get(contextKey);
    if (!existing) return;
    const prevSeq = BigInt(existing.next_input_sequence);
    const nextSeq = BigInt(sequence);
    storedContexts.set(contextKey, {
      ...existing,
      ...(options?.activateContext ? { target_residency: "active" } : {}),
      next_input_sequence: (nextSeq > prevSeq ? nextSeq : prevSeq).toString(),
      ...(options?.bumpRevision !== false
        ? { state_revision: (BigInt(existing.state_revision) + 1n).toString() }
        : {}),
    });
  };
  const rebindMembershipEpoch = (
    contextKey: string,
    nextMembershipEpochId: string,
  ): void => {
    const existing = storedContexts.get(contextKey);
    if (!existing) return;
    storedContexts.set(contextKey, {
      ...existing,
      membership_epoch_id: nextMembershipEpochId,
      state_revision: (BigInt(existing.state_revision) + 1n).toString(),
    });
  };
  const residencyWrites: RecordedResidencyWrite[] = [];
  let conflictCount = 0;
  let waitingScans = 0;
  const runs = new Map<string, StoredRunState>();
  const steers = new Map<string, StoredSteerState>();
  const finishedRuns: Array<{
    readonly runId: string;
    readonly contextKey: string;
    readonly inputIds: readonly string[];
    readonly promptText: string;
    readonly terminal: WireRunTerminal;
  }> = [];
  const recentlyUsedKeys: string[] = [];
  const registrationStatuses = new Map<string, "active" | "updating">();

  for (const spec of agents) {
    const ref: ExecutionContextRef = {
      kind: "meta",
      agentId: spec.agentId,
      roomId: spec.roomId,
    };
    const wireRef = {
      kind: "meta" as const,
      agent_id: spec.agentId,
      room_id: spec.roomId,
    };
    const contextKey = encodeExecutionContextRef(ref);
    recentlyUsedKeys.push(contextKey);
    registrationStatuses.set(spec.agentId, "active");
    baseState.putConfig({
      agent_id: spec.agentId,
      tenant_id: TENANT_ID,
      actor_id: `actor-${spec.agentId}`,
      configuration_revision: "1",
      runtime_configuration_revision: "1",
      content_hash: `hash-${spec.agentId}`,
      permission_review: false,
      agent: {
        name: `Agent ${spec.agentId}`,
        instructions: "Respond concisely.",
      },
      runtime: {
        type: "local",
        model: spec.model,
        placement: {
          computer_id: COMPUTER_ID,
          tenant_id: TENANT_ID,
          owner_actor_id: OWNER_ACTOR_ID,
          runtime_type: spec.runtimeType,
          workspace_grant_id: GRANT_ID,
          assignment_revision: "1",
        },
      },
      resources: { skills: [], mcp_servers: [] },
    });
    const ensured = await baseState.client.ensureContext({
      ref: wireRef,
      target_residency: spec.initialResidency,
    });
    storedContexts.set(contextKey, structuredClone(ensured.context));
    if (spec.queuedRunId) {
      const seq = String(nextInputSequence++);
      const initialInputId = `msg-${spec.queuedRunId}`;
      const initialPayload: StoredRunInput["payload"] = {
        messageId: initialInputId,
        rawMessage: `Queued prompt for ${spec.agentId}`,
        segments: [
          { type: "text", content: `Queued prompt for ${spec.agentId}` },
        ],
        sourceInboxIds: [spec.roomId],
      };
      const initialInput: StoredRunInput = {
        inputId: initialInputId,
        sequence: seq,
        createdAtMs: teamhubNowMs(),
        sourceKind: "inbox",
        sourceInboxId: spec.roomId,
        payload: initialPayload,
      };
      runs.set(spec.queuedRunId, {
        runId: spec.queuedRunId,
        contextKey,
        status: "queued",
        attemptCount: 0,
        inputSequence: seq,
        createdAtMs: initialInput.createdAtMs,
        initialInputIds: [initialInputId],
        inputs: [initialInput],
        payload: initialPayload,
      });
    }
    if (spec.preRestartSteerGroupId) {
      const seq = String(nextInputSequence++);
      steers.set(spec.preRestartSteerGroupId, {
        groupId: spec.preRestartSteerGroupId,
        inputId: `input-${spec.preRestartSteerGroupId}`,
        contextKey,
        sequence: seq,
        selection: "trusted_inbox_notification",
        createdAtMs: teamhubNowMs(),
        settled: false,
        payload: {
          messageId: `msg-${spec.preRestartSteerGroupId}`,
          rawMessage: `Pre-restart steered prompt for ${spec.agentId} [${spec.preRestartSteerGroupId}]`,
          segments: [
            {
              type: "text",
              content: `Pre-restart steered prompt for ${spec.agentId} [${spec.preRestartSteerGroupId}]`,
            },
          ],
        },
      });
    }
  }

  // Strictly mirrors TeamHub's ListAgentContextsWithQueuedWork
  // (apps/teamhub/internal/store/queries/agent_runtime_state.sql:1712-1725):
  // includes ANY status='queued' Run (even unclaimable) and any steering input
  // with selection IN ('trusted_inbox_notification', 'runtime_response').
  const epochQueuedWorkKeys = (): string[] => {
    const waiting = new Set<string>();
    for (const run of runs.values()) {
      if (run.status === "queued") {
        waiting.add(run.contextKey);
      }
    }
    for (const steer of steers.values()) {
      if (
        !steer.settled &&
        (steer.selection === "trusted_inbox_notification" ||
          steer.selection === "runtime_response")
      ) {
        waiting.add(steer.contextKey);
      }
    }
    return [...waiting];
  };

  // Strictly mirrors TeamHub's ListAgentContextsWithWaitingRuns SQL
  // (apps/teamhub/internal/store/queries/agent_context_wakes.sql:26-34):
  // - claimable queued runs older than 30s ONLY when no `running` run exists
  // - trusted_inbox_notification / runtime_response steering inputs older than 30s
  // - joined against non-terminal contexts with `active` registration status.
  const listWaitingKeysSql = (enforceAgeThreshold = true): string[] => {
    const now = teamhubNowMs();
    const runningContextKeys = new Set<string>();
    for (const run of runs.values()) {
      if (run.status === "running") runningContextKeys.add(run.contextKey);
    }
    const waiting = new Set<string>();
    for (const run of runs.values()) {
      if (
        run.status === "queued" &&
        run.claimable !== false &&
        !runningContextKeys.has(run.contextKey) &&
        (!enforceAgeThreshold || now - run.createdAtMs > 30_000)
      ) {
        waiting.add(run.contextKey);
      }
    }
    for (const steer of steers.values()) {
      if (
        !steer.settled &&
        (steer.selection === "trusted_inbox_notification" ||
          steer.selection === "runtime_response") &&
        (!enforceAgeThreshold || now - steer.createdAtMs > 30_000)
      ) {
        waiting.add(steer.contextKey);
      }
    }
    return [...waiting].filter((contextKey) => {
      const ctx = storedContexts.get(contextKey);
      if (!ctx || ctx.terminal_reason !== undefined) return false;
      const agentId = ctx.ref.agent_id;
      return (registrationStatuses.get(agentId) ?? "active") === "active";
    });
  };

  const runStatusCounts = () => {
    const counts = {
      queued: 0,
      running: 0,
      succeeded: 0,
      failed: 0,
      canceled: 0,
    };
    for (const run of runs.values()) {
      counts[run.status] += 1;
    }
    return counts;
  };

  let nextEnqueuedRunSeq = 1;
  // Strictly mirrors TeamHub's three input paths:
  // - `"inbox"` (default, migrations/01016_...sql:703-714,777-835): inserts
  //   Run/Steer only and NEVER advances context.next_input_sequence or
  //   context.state_revision (only claimRun advances them). Subsequent ordinary
  //   Inbox messages on the SAME `sourceInboxId` coalesce into the latest
  //   matching `queued` Inbox Run (keeping `run_id` and deduplicated
  //   `initial_source_ids` unchanged while appending a new `input_id`).
  // - `"trusted_turn"` / `activateContext: true` (ActivateAgentExecutionContextForInput):
  //   advances next_input_sequence, bumps state_revision, sets target_residency="active".
  // - `"document"` (RecordAgentDocumentCommentContextInput):
  //   advances next_input_sequence and bumps state_revision.
  const enqueueRun = (
    contextKey: string,
    runId: string,
    messageId = `msg-${runId}`,
    promptText = `Queued prompt ${runId} [${messageId}]`,
    runOptions?: {
      readonly claimable?: boolean;
      readonly activateContext?: boolean;
      readonly inputMode?: "inbox" | "trusted_turn" | "document";
      readonly sourceInboxIds?: readonly string[];
      readonly sourceInboxId?: string;
      readonly coalesceSameInbox?: boolean;
      readonly inputId?: string;
    },
  ): string => {
    const seq = String(nextInputSequence++);
    const mode =
      runOptions?.inputMode ??
      (runOptions?.activateContext ? "trusted_turn" : "inbox");
    const sourceKind: StoredRunInput["sourceKind"] =
      mode === "trusted_turn" ? "trusted_turn" : "inbox";
    const resolvedSourceInboxId =
      runOptions?.sourceInboxId ??
      (runOptions?.sourceInboxIds?.length === 1
        ? runOptions.sourceInboxIds[0]
        : undefined);
    const resolvedSourceInboxIds =
      runOptions?.sourceInboxIds ??
      (resolvedSourceInboxId !== undefined
        ? [resolvedSourceInboxId]
        : undefined);
    const inputId = runOptions?.inputId ?? messageId;
    const inputPayload: StoredRunInput["payload"] = {
      messageId,
      rawMessage: promptText,
      segments: [{ type: "text", content: promptText }],
      ...(resolvedSourceInboxIds
        ? { sourceInboxIds: [...resolvedSourceInboxIds] }
        : {}),
    };
    const newInput: StoredRunInput = {
      inputId,
      sequence: seq,
      createdAtMs: teamhubNowMs(),
      sourceKind,
      ...(resolvedSourceInboxId !== undefined
        ? { sourceInboxId: resolvedSourceInboxId }
        : {}),
      payload: inputPayload,
    };
    // Mirrors TeamHub migrations/01016:777-831: coalesce subsequent same-Inbox
    // ordinary messages into the latest matching queued Inbox Run.
    if (
      mode === "inbox" &&
      resolvedSourceInboxId !== undefined &&
      runOptions?.coalesceSameInbox !== false
    ) {
      const candidate = [...runs.values()]
        .reverse()
        .find(
          (run) =>
            run.contextKey === contextKey &&
            run.status === "queued" &&
            run.claimable !== false &&
            run.inputs.length > 0 &&
            run.inputs.every(
              (existing) =>
                existing.sourceKind === "inbox" &&
                existing.sourceInboxId === resolvedSourceInboxId,
            ),
        );
      if (candidate) {
        candidate.inputs.push(newInput);
        candidate.initialInputIds.push(inputId);
        if (BigInt(seq) > BigInt(candidate.inputSequence)) {
          candidate.inputSequence = seq;
        }
        return seq;
      }
    }
    runs.set(runId, {
      runId,
      contextKey,
      status: "queued",
      attemptCount: 0,
      ...(runOptions?.claimable === false ? { claimable: false } : {}),
      inputSequence: seq,
      createdAtMs: newInput.createdAtMs,
      initialInputIds: [inputId],
      inputs: [newInput],
      payload: inputPayload,
    });
    if (mode !== "inbox") {
      recordContextInput(contextKey, seq, {
        activateContext:
          runOptions?.activateContext === true || mode === "trusted_turn",
      });
    }
    return seq;
  };

  const addCurrentEpochSteer = (
    contextKey: string,
    groupId: string,
    messageId = `msg-${groupId}`,
    promptText = `Steered prompt ${groupId} [${messageId}]`,
    selection: StoredSteerState["selection"] = "trusted_inbox_notification",
    steerOptions?: {
      readonly activateContext?: boolean;
      readonly inputMode?: "inbox" | "trusted_turn" | "document";
    },
  ): string => {
    const seq = String(nextInputSequence++);
    steers.set(groupId, {
      groupId,
      inputId: `input-${groupId}`,
      contextKey,
      sequence: seq,
      selection,
      createdAtMs: teamhubNowMs(),
      settled: false,
      payload: {
        messageId,
        rawMessage: promptText,
        segments: [{ type: "text", content: promptText }],
      },
    });
    const mode =
      steerOptions?.inputMode ??
      (steerOptions?.activateContext ? "trusted_turn" : "inbox");
    if (mode !== "inbox") {
      recordContextInput(contextKey, seq, {
        activateContext:
          steerOptions?.activateContext === true || mode === "trusted_turn",
      });
    }
    return seq;
  };

  const client: TeamHubRuntimeStateClient = new Proxy(baseState.client, {
    get(target, property, receiver) {
      if (property === "startEpoch") {
        // Strictly mirrors TeamHub StartEpoch (epoch.go:147-162): interrupts
        // earlier-epoch running Runs, converts trusted inbox steers into queued
        // Runs, and settles untrusted/non-inbox steers as `uncertain` without
        // enqueuing. Current-epoch steers must be inserted AFTER startEpoch via
        // `addCurrentEpochSteer(...)`.
        return async () => {
          const interruptedRunIds: string[] = [];
          for (const run of runs.values()) {
            if (run.status === "running" && run.claimEpoch !== activeEpoch) {
              run.status = "failed";
              run.terminal = {
                type: "failed",
                error: "process_interrupted",
                failure: { code: "interrupted" },
              };
              delete run.claimId;
              delete run.claimEpoch;
              interruptedRunIds.push(run.runId);
              bumpContextRevision(run.contextKey);
            }
          }
          for (const steer of steers.values()) {
            if (!steer.settled) {
              steer.settled = true;
              if (steer.selection === "trusted_inbox_notification") {
                const runId = `run-from-${steer.groupId}-${nextEnqueuedRunSeq++}`;
                steer.enqueuedRunId = runId;
                const steerInputId = steer.payload.messageId;
                const steerRunInput: StoredRunInput = {
                  inputId: steerInputId,
                  sequence: steer.sequence,
                  createdAtMs: steer.createdAtMs,
                  sourceKind: "inbox",
                  payload: steer.payload,
                };
                runs.set(runId, {
                  runId,
                  contextKey: steer.contextKey,
                  status: "queued",
                  attemptCount: 0,
                  inputSequence: steer.sequence,
                  createdAtMs: steer.createdAtMs,
                  initialInputIds: [steerInputId],
                  inputs: [steerRunInput],
                  payload: steer.payload,
                });
              } else {
                steer.settledOutcome = "uncertain";
              }
              bumpContextRevision(steer.contextKey);
            }
          }
          return {
            interrupted_run_ids: interruptedRunIds,
            waiting_context_keys: epochQueuedWorkKeys(),
          };
        };
      }
      if (property === "listRecentlyUsedContexts") {
        return async () => [...recentlyUsedKeys];
      }
      if (property === "listWaitingContexts") {
        return async () => {
          waitingScans += 1;
          return listWaitingKeysSql(true);
        };
      }
      if (property === "ensureContext") {
        return async (
          body: Parameters<TeamHubRuntimeStateClient["ensureContext"]>[0],
          signal?: AbortSignal,
        ) => {
          const execute = async () => {
            if (body.ref.kind === "meta") {
              const contextKey = encodeExecutionContextRef({
                kind: "meta",
                agentId: body.ref.agent_id,
                roomId: body.ref.room_id,
              });
              const existing = storedContexts.get(contextKey);
              if (existing) {
                return { created: false, context: structuredClone(existing) };
              }
              const ensured = await target.ensureContext(body);
              storedContexts.set(contextKey, structuredClone(ensured.context));
              return ensured;
            }
            return target.ensureContext(body);
          };
          return raceAbortSignal(
            () =>
              options?.onEnsureContext
                ? options.onEnsureContext(body, execute, signal)
                : execute(),
            signal,
          );
        };
      }
      if (property === "getContext") {
        return async (contextKey: string, signal?: AbortSignal) => {
          const execute = async () => {
            const context = storedContexts.get(contextKey);
            if (!context) {
              throw Object.assign(
                new Error(`Execution Context ${contextKey} was not found`),
                { status: 404 as const },
              );
            }
            return structuredClone(context);
          };
          return raceAbortSignal(
            () =>
              options?.onGetContext
                ? options.onGetContext(contextKey, execute, signal)
                : execute(),
            signal,
          );
        };
      }
      if (property === "listContexts") {
        return async (agentId?: string) =>
          [...storedContexts.values()]
            .filter((context) => !agentId || context.ref.agent_id === agentId)
            .map((context) => structuredClone(context));
      }
      if (property === "setContextResidency") {
        return async (
          body: Parameters<TeamHubRuntimeStateClient["setContextResidency"]>[0],
          signal?: AbortSignal,
        ) => {
          const execute = async () => {
            if (signal?.aborted) {
              throw signal.reason instanceof Error
                ? signal.reason
                : new Error("Request aborted");
            }
            residencyWrites.push({
              contextKey: body.context_key,
              targetResidency: body.target_residency,
              expectedRevision: body.expected_revision,
            });
            const current = storedContexts.get(body.context_key);
            if (!current) {
              throw Object.assign(
                new Error(
                  `Execution Context ${body.context_key} was not found`,
                ),
                { status: 404 as const },
              );
            }
            if (current.state_revision !== body.expected_revision) {
              // Mirrors TeamHub context.go:573-577 idempotent same-target rev+1
              // response when a concurrent write already committed expected+1
              // with the same target_residency.
              if (
                current.target_residency === body.target_residency &&
                BigInt(current.state_revision) ===
                  BigInt(body.expected_revision) + 1n
              ) {
                return structuredClone(current);
              }
              conflictCount += 1;
              throw new TeamHubRuntimeStateError(
                409,
                "Execution Context revision conflict",
                "AGENT_RUNTIME_CONFLICT",
                false,
              );
            }
            const updated: RuntimeContext = {
              ...current,
              target_residency: body.target_residency,
              state_revision: (BigInt(current.state_revision) + 1n).toString(),
            };
            storedContexts.set(body.context_key, updated);
            return structuredClone(updated);
          };
          return raceAbortSignal(
            () =>
              options?.onSetContextResidency
                ? options.onSetContextResidency(body, execute, signal)
                : execute(),
            signal,
          );
        };
      }
      if (property === "deleteContext") {
        return async (
          body: Parameters<TeamHubRuntimeStateClient["deleteContext"]>[0],
        ) => {
          const current = storedContexts.get(body.context_key);
          if (!current) {
            return { deleted: false };
          }
          if (current.state_revision !== body.expected_revision) {
            conflictCount += 1;
            throw new TeamHubRuntimeStateError(
              409,
              "Execution Context revision conflict",
              "AGENT_RUNTIME_CONFLICT",
              false,
            );
          }
          storedContexts.delete(body.context_key);
          return { deleted: true };
        };
      }
      if (property === "getWorkState") {
        // Strictly mirrors AgentRuntimeContextHasPendingWork
        // (agent_runtime_state.sql:1126-1133) and ListAgentContextMessageSteers
        // (agent_runtime_state.sql:1668-1674):
        // - `has_pending_work` includes ANY queued (even unclaimable), running,
        //   or steering input (even plain `steer`).
        // - `has_queued_runs` / `next_queued_run` reflect claimable queued runs.
        // - `message_steers` includes ONLY `trusted_inbox_notification` and
        //   `runtime_response` steering inputs.
        return async (contextKey: string, signal?: AbortSignal) => {
          const execute = async () => {
            const nextQueued = [...runs.values()].find(
              (run) =>
                run.contextKey === contextKey &&
                run.status === "queued" &&
                run.claimable !== false,
            );
            const hasQueuedRuns = nextQueued !== undefined;
            const hasAnyQueuedOrRunning = [...runs.values()].some(
              (run) =>
                run.contextKey === contextKey &&
                (run.status === "queued" || run.status === "running"),
            );
            const hasAnySteering = [...steers.values()].some(
              (steer) => steer.contextKey === contextKey && !steer.settled,
            );
            const messageSteers = [...steers.values()].filter(
              (steer) =>
                steer.contextKey === contextKey &&
                !steer.settled &&
                (steer.selection === "trusted_inbox_notification" ||
                  steer.selection === "runtime_response"),
            );
            return {
              has_queued_runs: hasQueuedRuns,
              has_pending_work: hasAnyQueuedOrRunning || hasAnySteering,
              ...(nextQueued
                ? {
                    next_queued_run: {
                      run_id: nextQueued.runId,
                      // Mirrors TeamHub status.go:291-298: deduplicates source
                      // inbox IDs across all initial inputs on the queued Run.
                      initial_source_ids: [
                        ...new Set(
                          nextQueued.inputs.flatMap(
                            (input) => input.payload.sourceInboxIds ?? [],
                          ),
                        ),
                      ],
                    },
                  }
                : {}),
              ...(messageSteers.length > 0
                ? {
                    message_steers: messageSteers.map((steer) => ({
                      input_id: steer.inputId,
                      source_kind: "inbox" as const,
                      sequence: steer.sequence,
                      status: "steering" as const,
                      selection_result: { selected: steer.selection },
                      steer_group_id: steer.groupId,
                      created_at: new Date(steer.createdAtMs).toISOString(),
                      payload: steer.payload,
                    })),
                  }
                : {}),
            };
          };
          return raceAbortSignal(
            () =>
              options?.onGetWorkState
                ? options.onGetWorkState(contextKey, execute, signal)
                : execute(),
            signal,
          );
        };
      }
      if (property === "getSession") {
        return async (contextKey: string, signal?: AbortSignal) => {
          const execute = () => target.getSession(contextKey, signal);
          return raceAbortSignal(
            () =>
              options?.onGetSession
                ? options.onGetSession(contextKey, execute, signal)
                : execute(),
            signal,
          );
        };
      }
      if (property === "openStatus") {
        return async (
          body: Parameters<TeamHubRuntimeStateClient["openStatus"]>[0],
          signal?: AbortSignal,
        ) => {
          const execute = () => target.openStatus(body, signal);
          return raceAbortSignal(
            () =>
              options?.onOpenStatus
                ? options.onOpenStatus(body, execute, signal)
                : execute(),
            signal,
          );
        };
      }
      if (property === "offerPresentationEvents") {
        return async (
          body: Parameters<
            TeamHubRuntimeStateClient["offerPresentationEvents"]
          >[0],
          signal?: AbortSignal,
        ) => {
          const execute = () => target.offerPresentationEvents(body, signal);
          return raceAbortSignal(
            () =>
              options?.onOfferPresentationEvents
                ? options.onOfferPresentationEvents(body, execute, signal)
                : execute(),
            signal,
          );
        };
      }
      if (property === "enqueueSteer") {
        // Strictly mirrors TeamHub EnqueueSteer (steer.go:35-44): repeated
        // enqueue of an already-enqueued steer group returns its existing
        // run_id idempotently; missing or uncertain-settled steers return 404.
        return async (
          body: Parameters<TeamHubRuntimeStateClient["enqueueSteer"]>[0],
          signal?: AbortSignal,
        ) =>
          raceAbortSignal(async () => {
            if (body.epoch !== activeEpoch) {
              throw new TeamHubRuntimeStateError(
                409,
                "Execution Context epoch is fenced",
                "CONTEXT_FENCED",
                false,
              );
            }
            const steer = steers.get(body.group_id);
            if (!steer) {
              throw Object.assign(
                new Error(`Steer ${body.group_id} not found`),
                { status: 404 },
              );
            }
            if (steer.settled) {
              if (steer.enqueuedRunId) {
                return { run_id: steer.enqueuedRunId };
              }
              throw Object.assign(
                new Error(`Steer ${body.group_id} not found`),
                { status: 404 },
              );
            }
            steer.settled = true;
            bumpContextRevision(body.context_key);
            const runId = `run-from-${body.group_id}-${nextEnqueuedRunSeq++}`;
            steer.enqueuedRunId = runId;
            const steerInputId = steer.payload.messageId;
            const steerRunInput: StoredRunInput = {
              inputId: steerInputId,
              sequence: steer.sequence,
              createdAtMs: steer.createdAtMs,
              sourceKind: "inbox",
              payload: steer.payload,
            };
            runs.set(runId, {
              runId,
              contextKey: body.context_key,
              status: "queued",
              attemptCount: 0,
              inputSequence: steer.sequence,
              createdAtMs: steer.createdAtMs,
              initialInputIds: [steerInputId],
              inputs: [steerRunInput],
              payload: steer.payload,
            });
            return { run_id: runId };
          }, signal);
      }
      if (property === "claimRun") {
        return async (
          body: Parameters<TeamHubRuntimeStateClient["claimRun"]>[0],
          signal?: AbortSignal,
        ) => {
          const execute = async () => {
            if (body.epoch !== activeEpoch) {
              throw new TeamHubRuntimeStateError(
                409,
                "Execution Context epoch is fenced",
                "CONTEXT_FENCED",
                false,
              );
            }
            const ctx = storedContexts.get(body.context_key);
            if (!ctx) {
              throw new TeamHubRuntimeStateError(
                404,
                `Execution Context ${body.context_key} not found`,
                "NOT_FOUND",
                false,
              );
            }
            // Mirrors TeamHub run_session.go:60-61: non-active registration
            // returns 409 Conflict before inspecting running runs.
            if (
              (registrationStatuses.get(ctx.ref.agent_id) ?? "active") !==
              "active"
            ) {
              throw new TeamHubRuntimeStateError(
                409,
                "Agent registration is not active",
                "AGENT_RUNTIME_CONFLICT",
                false,
              );
            }
            const serializeClaimedInputs = (run: StoredRunState) =>
              run.inputs.map((input) => ({
                input_id: input.inputId,
                source_kind: input.sourceKind,
                ...(input.sourceInboxId !== undefined
                  ? { source_inbox_id: input.sourceInboxId }
                  : {}),
                sequence: input.sequence,
                status: "handled" as const,
                created_at: new Date(input.createdAtMs).toISOString(),
                payload: input.payload,
              }));
            const maxRunInputSequence = (run: StoredRunState): string => {
              let max = BigInt(run.inputSequence);
              for (const input of run.inputs) {
                const seq = BigInt(input.sequence);
                if (seq > max) max = seq;
              }
              return max.toString();
            };
            // Mirrors TeamHub run_session.go:67-81 claim_id idempotency:
            // a running Run is only returned again for the exact same epoch + claim_id.
            const running = [...runs.values()].find(
              (run) =>
                run.contextKey === body.context_key && run.status === "running",
            );
            if (running) {
              if (
                running.claimEpoch !== body.epoch ||
                running.claimId !== body.claim_id
              ) {
                return { claimed: false as const };
              }
              return {
                claimed: true as const,
                run: {
                  run_id: running.runId,
                  attempt_count: running.attemptCount,
                  continues_context: false,
                  inputs: serializeClaimedInputs(running),
                },
              };
            }
            const next = [...runs.values()].find(
              (run) =>
                run.contextKey === body.context_key &&
                run.status === "queued" &&
                run.claimable !== false,
            );
            if (!next) {
              return { claimed: false as const };
            }
            next.status = "running";
            next.attemptCount += 1;
            next.claimId = body.claim_id;
            next.claimEpoch = body.epoch;
            // Mirrors TeamHub RecordAgentExecutionContextClaimedRun
            // (run_session.go:144, agent_runtime_state.sql:526-535): claimRun
            // advances context.next_input_sequence to the claimed Run's max
            // input sequence across all coalesced inputs and increments revision.
            recordContextInput(body.context_key, maxRunInputSequence(next));
            return {
              claimed: true as const,
              run: {
                run_id: next.runId,
                attempt_count: next.attemptCount,
                continues_context: false,
                inputs: serializeClaimedInputs(next),
              },
            };
          };
          return raceAbortSignal(
            () =>
              options?.onClaimRun
                ? options.onClaimRun(body, execute, signal)
                : execute(),
            signal,
          );
        };
      }
      if (property === "requeueRun") {
        // Strictly mirrors TeamHub RequeueLocalRun (run_session.go:545-557):
        // only running Runs under the current epoch requeue; queued is
        // idempotent; terminal Runs or wrong epochs reject with 409 Conflict.
        return async (
          body: Parameters<TeamHubRuntimeStateClient["requeueRun"]>[0],
          signal?: AbortSignal,
        ) => {
          const execute = async () => {
            if (body.epoch !== activeEpoch) {
              throw new TeamHubRuntimeStateError(
                409,
                "Execution Context epoch is fenced",
                "CONTEXT_FENCED",
                false,
              );
            }
            const run = runs.get(body.run_id);
            if (!run || run.contextKey !== body.context_key) {
              throw new TeamHubRuntimeStateError(
                404,
                `Run ${body.run_id} not found`,
                "NOT_FOUND",
                false,
              );
            }
            if (run.status === "queued") {
              return { success: true };
            }
            if (run.status !== "running" || run.claimEpoch !== body.epoch) {
              throw new TeamHubRuntimeStateError(
                409,
                `Run ${body.run_id} cannot be requeued from status ${run.status}`,
                "AGENT_RUNTIME_CONFLICT",
                false,
              );
            }
            run.status = "queued";
            delete run.claimId;
            delete run.claimEpoch;
            bumpContextRevision(body.context_key);
            return { success: true };
          };
          return raceAbortSignal(
            () =>
              options?.onRequeueRun
                ? options.onRequeueRun(body, execute, signal)
                : execute(),
            signal,
          );
        };
      }
      if (property === "finishRun") {
        // Strictly mirrors TeamHub FinishLocalRun (run_session.go:625-665):
        // rejects finishing non-running Runs unless idempotent terminal or
        // upstream-canceled with reason, and fences mismatched epochs.
        return async (
          body: Parameters<TeamHubRuntimeStateClient["finishRun"]>[0],
          signal?: AbortSignal,
        ) => {
          const execute = async () => {
            if (body.epoch !== activeEpoch) {
              throw new TeamHubRuntimeStateError(
                409,
                "Execution Context epoch is fenced",
                "CONTEXT_FENCED",
                false,
              );
            }
            const run = runs.get(body.run_id);
            if (!run || run.contextKey !== body.context_key) {
              throw new TeamHubRuntimeStateError(
                404,
                `Run ${body.run_id} not found`,
                "NOT_FOUND",
                false,
              );
            }
            const expectedStatus =
              body.terminal.type === "succeeded"
                ? "succeeded"
                : body.terminal.type === "canceled"
                  ? "canceled"
                  : "failed";
            if (run.status !== "running") {
              const sameTerminal =
                run.status === expectedStatus &&
                JSON.stringify(run.terminal) === JSON.stringify(body.terminal);
              const upstreamCanceled =
                run.status === "canceled" &&
                typeof (
                  run.terminal as { readonly reason?: unknown } | undefined
                )?.reason === "string" &&
                ((run.terminal as { readonly reason?: string }).reason ?? "")
                  .length > 0;
              if (!sameTerminal && !upstreamCanceled) {
                throw new TeamHubRuntimeStateError(
                  409,
                  `Run ${body.run_id} is not running (status: ${run.status})`,
                  "AGENT_RUNTIME_CONFLICT",
                  false,
                );
              }
              return {
                run: {
                  run_id: run.runId,
                  context_key: run.contextKey,
                  status: run.status,
                  attempt_count: run.attemptCount,
                  initial_input_ids: [...run.initialInputIds],
                  steer_input_ids: [],
                  terminal: run.terminal,
                },
              };
            }
            if (run.claimEpoch !== body.epoch) {
              throw new TeamHubRuntimeStateError(
                409,
                "Run epoch is fenced",
                "CONTEXT_FENCED",
                false,
              );
            }
            run.status = expectedStatus;
            run.terminal = body.terminal;
            delete run.claimId;
            delete run.claimEpoch;
            bumpContextRevision(body.context_key);
            finishedRuns.push({
              runId: body.run_id,
              contextKey: body.context_key,
              inputIds: run.inputs.map((input) => input.inputId),
              promptText: run.inputs
                .map((input) => input.payload.rawMessage)
                .join("\n"),
              terminal: body.terminal,
            });
            let session;
            if (body.session) {
              session = await target.checkpointSession({
                context_key: body.context_key,
                epoch: body.epoch,
                checkpoint: body.session,
              });
              bumpContextRevision(body.context_key);
            }
            return {
              run: {
                run_id: run.runId,
                context_key: run.contextKey,
                status: run.status,
                attempt_count: run.attemptCount,
                initial_input_ids: [...run.initialInputIds],
                steer_input_ids: [],
                terminal: run.terminal,
              },
              ...(session ? { session } : {}),
            };
          };
          return raceAbortSignal(
            () =>
              options?.onFinishRun
                ? options.onFinishRun(body, execute, signal)
                : execute(),
            signal,
          );
        };
      }
      if (property === "getRun") {
        return async (
          _contextKey: string,
          runId: string,
          signal?: AbortSignal,
        ) =>
          raceAbortSignal(async () => {
            const run = runs.get(runId);
            if (!run) {
              throw Object.assign(new Error(`Run ${runId} not found`), {
                status: 404,
              });
            }
            return {
              run_id: run.runId,
              status: run.status,
              attempt_count: run.attemptCount,
              initial_input_ids: [...run.initialInputIds],
              steer_input_ids: [],
              ...(run.terminal ? { terminal: run.terminal } : {}),
            };
          }, signal);
      }
      if (property === "getRunReplyStatus") {
        return async () => ({ replied: true });
      }
      return Reflect.get(target, property, receiver);
    },
  });

  const gateway = createTestRunnerGateway({
    heartbeatIntervalMs: 60_000,
    heartbeatTimeoutMs: 600_000,
    localComputerReconnectWaitMs: 0,
    contextContent: {
      publicOrigin: "https://agent.example.test",
      signingKey: "issue-1999-test-signing-key-0123456789",
    },
  });

  const registry = testRegistryOf(gateway);
  for (const spec of agents) {
    registry.place(
      COMPUTER_ID,
      testRunnerPlacement({
        agentId: spec.agentId,
        tenantId: TENANT_ID,
        ownerActorId: OWNER_ACTOR_ID,
        runtimeType: spec.runtimeType,
        model: spec.model,
        workspaceGrantId: GRANT_ID,
        assignmentRevision: 1,
      }),
    );
  }

  const operationStarts: RecordedOperationStart[] = [];
  const connectionRef: { current?: RunnerGatewayConnection } = {};
  const pendingEnsures: Array<
    Extract<AgentToDaemonEnvelope, { readonly type: "agent_runner.ensure" }>
  > = [];
  const acknowledgeEnsure = (
    envelope: Extract<
      AgentToDaemonEnvelope,
      { readonly type: "agent_runner.ensure" }
    >,
  ): void => {
    const activeConnection = connectionRef.current;
    if (!activeConnection) {
      pendingEnsures.push(envelope);
      return;
    }
    queueMicrotask(() => {
      void activeConnection.receive({
        type: "agent_runner.state",
        state: "ready",
        protocol_version: envelope.protocol_version,
        command_id: envelope.command_id,
        runner_id: envelope.runner_id,
        tenant_id: envelope.tenant_id,
        registration_id: envelope.registration_id,
        assignment_revision: envelope.assignment_revision,
        agent_id: envelope.agent_id,
        connection_epoch: envelope.connection_epoch,
        runner_revision: envelope.runner_revision,
        runner_pid: 4242,
      });
    });
  };
  const peer: RunnerGatewayPeer = {
    async send(envelope: AgentToDaemonEnvelope): Promise<void> {
      if (envelope.type === "agent_runner.ensure") {
        acknowledgeEnsure(envelope);
        return;
      }
      if (envelope.type === "operation.start") {
        const start: OperationStart = envelope;
        const deliveredText =
          start.request.kind === "run.start" ? start.request.input.text : "";
        operationStarts.push({
          operationId: start.operation_id,
          contextKey: start.execution_context_key,
          runtimeType: start.runtime_type,
          ...(start.request.runtime.model
            ? { model: start.request.runtime.model }
            : {}),
          runId: start.request.run_context.execution_run_ref,
          deliveredText,
        });
        queueMicrotask(() => {
          const activeConnection = connectionRef.current;
          if (!activeConnection) return;
          void (async () => {
            const finalResponse = `Completed on ${start.runtime_type}`;
            await activeConnection.receive(
              runnerOperationEvent(start, 1, {
                type: "operation.accepted",
                command_id: start.command_id,
                runner_pid: 4242,
              }),
            );
            await activeConnection.receive(
              runnerOperationEvent(start, 2, {
                type: "operation.event",
                event: {
                  type: "run.started",
                  turn_id: `turn-${start.operation_id}`,
                  session: {
                    threadId: `thread-${start.execution_context_key}`,
                  },
                },
              }),
            );
            await activeConnection.receive(
              runnerOperationEvent(start, 3, {
                type: "operation.event",
                event: {
                  type: "message.delta",
                  message_id: `reply-${start.operation_id}`,
                  delta: finalResponse,
                },
              }),
            );
            await activeConnection.receive(
              runnerOperationEvent(start, 4, {
                type: "operation.completed",
                result: {
                  type: "run",
                  final_response: finalResponse,
                  session: {
                    threadId: `thread-${start.execution_context_key}`,
                  },
                },
              }),
            );
          })();
        });
      }
    },
    close() {},
  };

  const initialAntigravityStatus = options?.initialAntigravityStatus ?? "error";
  const initialDiagnostics = makeDiagnostics({
    codexReady: true,
    antigravityStatus: initialAntigravityStatus,
  });
  const connection = await gateway.acceptConnection(
    {
      runnerId: COMPUTER_ID,
      credentialGeneration: 0,
      tenantOwners: [{ tenantId: TENANT_ID, ownerActorId: OWNER_ACTOR_ID }],
    },
    makeHello(initialDiagnostics),
    peer,
  );
  connectionRef.current = connection;
  for (const pending of pendingEnsures.splice(0)) {
    acknowledgeEnsure(pending);
  }
  await flushIO(4);
  expect(gateway.isLocalComputerExecutionReady(COMPUTER_ID)).toBe(true);
  expect(gateway.isLocalRuntimeExecutionReady(COMPUTER_ID, "codex")).toBe(true);
  expect(gateway.isLocalRuntimeExecutionReady(COMPUTER_ID, "antigravity")).toBe(
    initialAntigravityStatus === "ready",
  );

  const localMcpRelay: LocalMcpRelayRegistrar = {
    register: () => [],
    rebind: () => {},
    revoke: () => {},
  };

  const runtimeStatusPublisher = options?.useRealStatusPublisher
    ? createRuntimeStatusPublisher({ client })
    : undefined;

  const application = createAgentManagerApplication({
    identityResolver: {
      resolveIdentity: async (agentId) => ({
        actorId: `actor-${agentId}`,
        agentType: "general",
        sponsor: { actorId: OWNER_ACTOR_ID, displayName: "Alice" },
      }),
    },
    stateBackend: { kind: "teamhub", client },
    contextHost: await createAgentContextHost({ rootPath: root }),
    runnerGateway: gateway,
    contextViewSessions: createContextViewSessions(),
    localMcpRelay,
    ...(runtimeStatusPublisher ? { runtimeStatusPublisher } : {}),
    ...(options?.mcpContextResolver
      ? { mcpContextResolver: options.mcpContextResolver }
      : {}),
  });

  let activeConn = connection;
  let diagnosticsRevision = 1;
  const sendHeartbeat = async (): Promise<void> => {
    await activeConn.receive({
      type: "runner.heartbeat",
      protocol_version: "2",
      runner_id: COMPUTER_ID,
      sent_at: new Date().toISOString(),
      active_operation_ids: [],
    });
  };
  const sendDiagnostics = async (
    diagnostics: RunnerHello["runtime_diagnostics"],
  ): Promise<void> => {
    diagnosticsRevision += 1;
    await activeConn.receive({
      type: "runner.runtime_diagnostics",
      protocol_version: "2",
      runner_id: COMPUTER_ID,
      sent_at: new Date().toISOString(),
      revision: diagnosticsRevision,
      runtime_diagnostics: diagnostics,
    });
  };
  const disconnectRunner = async (): Promise<void> => {
    activeConn.disconnect();
    connectionRef.current = undefined;
    await flushIO(4);
  };
  const reconnectRunner = async (
    diagnostics: RunnerHello["runtime_diagnostics"],
  ): Promise<void> => {
    activeConn = await gateway.acceptConnection(
      {
        runnerId: COMPUTER_ID,
        credentialGeneration: 0,
        tenantOwners: [{ tenantId: TENANT_ID, ownerActorId: OWNER_ACTOR_ID }],
      },
      makeHello(diagnostics),
      peer,
    );
    connectionRef.current = activeConn;
    for (const pending of pendingEnsures.splice(0)) {
      acknowledgeEnsure(pending);
    }
    await flushIO(4);
  };

  const cleanup = async () => {
    try {
      await application.agentManager.close();
      await runtimeStatusPublisher?.close();
      await application.closeRuntimeHosts();
    } finally {
      activeConn.disconnect();
      gateway.close();
      logSpy.mockRestore();
      warnSpy.mockRestore();
      errorSpy.mockRestore();
      setAgentLogOptions();
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true });
    }
  };

  return {
    application,
    gateway,
    client,
    logs,
    residencyWrites,
    operationStarts,
    finishedRuns,
    runs,
    steers,
    storedContexts,
    registrationStatuses,
    enqueueRun,
    addCurrentEpochSteer,
    rebindMembershipEpoch,
    setClockSkewMs: (ms: number) => {
      clockSkewMs = ms;
    },
    runStatusCounts,
    conflictCount: () => conflictCount,
    waitingScans: () => waitingScans,
    waitingKeys: () => listWaitingKeysSql(false),
    waitingScanKeys: () => listWaitingKeysSql(true),
    sendHeartbeat,
    sendDiagnostics,
    disconnectRunner,
    reconnectRunner,
    cleanup,
  };
}

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  try {
    await Promise.all(cleanups.splice(0).map((fn) => fn()));
  } finally {
    vi.useRealTimers();
    vi.restoreAllMocks();
    setAgentLogOptions();
    vi.unstubAllEnvs();
  }
});

const refOf = (agentId: string, roomId: string): ExecutionContextRef => ({
  kind: "meta",
  agentId,
  roomId,
});

describe("Issue #1999 isolated E2E regression: per-runtime readiness isolation", () => {
  it("scenario 1: handles >94s delayed runtime readiness without residency storms, clobbers, or drops, and delivers every Codex and Antigravity queued/steered input exact-once", async () => {
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "Date", "performance"],
    });
    const agents: AgentSpec[] = [
      {
        agentId: "agent-codex-idle-1",
        roomId: "room-codex-1",
        runtimeType: "codex",
        model: "codex-default",
        initialResidency: "suspended",
      },
      {
        agentId: "agent-codex-idle-2",
        roomId: "room-codex-2",
        runtimeType: "codex",
        model: "codex-default",
        initialResidency: "suspended",
      },
      {
        agentId: "agent-codex-queued",
        roomId: "room-codex-3",
        runtimeType: "codex",
        model: "codex-default",
        initialResidency: "active",
        queuedRunId: "run-codex-1",
      },
      {
        agentId: "agent-codex-steered",
        roomId: "room-codex-4",
        runtimeType: "codex",
        model: "codex-default",
        initialResidency: "active",
      },
      {
        agentId: "agent-ag-idle-1",
        roomId: "room-ag-1",
        runtimeType: "antigravity",
        model: ANTIGRAVITY_MODEL,
        initialResidency: "suspended",
      },
      {
        agentId: "agent-ag-idle-2",
        roomId: "room-ag-2",
        runtimeType: "antigravity",
        model: ANTIGRAVITY_MODEL,
        initialResidency: "suspended",
      },
      {
        agentId: "agent-ag-idle-3",
        roomId: "room-ag-3",
        runtimeType: "antigravity",
        model: ANTIGRAVITY_MODEL,
        initialResidency: "suspended",
      },
      {
        agentId: "agent-ag-idle-4",
        roomId: "room-ag-4",
        runtimeType: "antigravity",
        model: ANTIGRAVITY_MODEL,
        initialResidency: "suspended",
      },
      {
        agentId: "agent-ag-queued",
        roomId: "room-ag-5",
        runtimeType: "antigravity",
        model: ANTIGRAVITY_MODEL,
        initialResidency: "active",
        queuedRunId: "run-ag-1",
      },
      {
        agentId: "agent-ag-pre-steered",
        roomId: "room-ag-6",
        runtimeType: "antigravity",
        model: ANTIGRAVITY_MODEL,
        initialResidency: "active",
        preRestartSteerGroupId: "steer-ag-pre",
      },
      {
        agentId: "agent-ag-steered",
        roomId: "room-ag-7",
        runtimeType: "antigravity",
        model: ANTIGRAVITY_MODEL,
        initialResidency: "active",
      },
    ];
    const h = await createIsolatedHarness(agents);
    cleanups.push(h.cleanup);

    const codexSteeredKey = encodeExecutionContextRef(
      refOf("agent-codex-steered", "room-codex-4"),
    );
    const agSteeredKey = encodeExecutionContextRef(
      refOf("agent-ag-steered", "room-ag-7"),
    );

    const restoreAbort = new AbortController();
    await h.application.startRuntimeState();
    // Insert current-epoch steers AFTER startEpoch (strictly matching TeamHub
    // StartEpoch semantics where all pre-epoch steers become queued Runs).
    h.addCurrentEpochSteer(
      codexSteeredKey,
      "steer-codex-1",
      "msg-steer-codex-1",
      "Current-epoch Codex steer [msg-steer-codex-1]",
    );
    h.addCurrentEpochSteer(
      agSteeredKey,
      "steer-ag-current",
      "msg-steer-ag-current",
      "Current-epoch Antigravity steer [msg-steer-ag-current]",
    );
    await h.application.agentManager.restore();
    await h.application.restoreRecentlyUsedRuntimeContexts(restoreAbort.signal);
    await waitUntil(
      () =>
        h.finishedRuns.some((entry) =>
          entry.inputIds.includes("msg-run-codex-1"),
        ) &&
        h.finishedRuns.some((entry) =>
          entry.inputIds.includes("msg-steer-codex-1"),
        ),
      "codex queued and steered runs complete",
    );
    await flushIO(4);

    const agIdleKeys = [
      encodeExecutionContextRef(refOf("agent-ag-idle-1", "room-ag-1")),
      encodeExecutionContextRef(refOf("agent-ag-idle-2", "room-ag-2")),
      encodeExecutionContextRef(refOf("agent-ag-idle-3", "room-ag-3")),
      encodeExecutionContextRef(refOf("agent-ag-idle-4", "room-ag-4")),
    ];
    const agQueuedKey = encodeExecutionContextRef(
      refOf("agent-ag-queued", "room-ag-5"),
    );
    const agPreSteeredKey = encodeExecutionContextRef(
      refOf("agent-ag-pre-steered", "room-ag-6"),
    );

    // 1. Codex is unblocked immediately: idle active, both queued and steered inputs succeed exact-once with real delivered prompt content.
    expect(
      await h.application.agentManager.getContextStatus(
        refOf("agent-codex-idle-1", "room-codex-1"),
      ),
    ).toBe("active");
    expect(
      await h.application.agentManager.getContextStatus(
        refOf("agent-codex-idle-2", "room-codex-2"),
      ),
    ).toBe("active");
    const codexExpectedDeliveries = [
      {
        inputId: "msg-run-codex-1",
        expectedText: "Queued prompt for agent-codex-queued",
      },
      {
        inputId: "msg-steer-codex-1",
        expectedText: "Current-epoch Codex steer [msg-steer-codex-1]",
      },
    ];
    for (const { inputId, expectedText } of codexExpectedDeliveries) {
      expect(
        h.finishedRuns.filter((entry) => entry.inputIds.includes(inputId)),
      ).toEqual([
        expect.objectContaining({
          inputIds: [inputId],
          terminal: expect.objectContaining({ type: "succeeded" }),
        }),
      ]);
      expect(
        h.operationStarts.filter(
          (op) =>
            op.runtimeType === "codex" &&
            op.deliveredText.includes(expectedText),
        ),
      ).toHaveLength(1);
    }

    // 2. Idle Antigravity contexts are parked cleanly with zero residency writes.
    for (const key of agIdleKeys) {
      expect(
        h.residencyWrites.filter((write) => write.contextKey === key),
      ).toHaveLength(0);
    }

    // 3. Presence preparation must NOT clobber queued/steered Antigravity contexts back to suspended.
    h.application.prepareRuntimeContextForPresence(agQueuedKey);
    h.application.prepareRuntimeContextForPresence(agPreSteeredKey);
    h.application.prepareRuntimeContextForPresence(agSteeredKey);
    await flushIO(4);
    expect(
      h.residencyWrites.filter(
        (write) =>
          (write.contextKey === agQueuedKey ||
            write.contextKey === agPreSteeredKey ||
            write.contextKey === agSteeredKey) &&
          write.targetResidency === "suspended",
      ),
    ).toHaveLength(0);

    // 4. Advance past the old 90s-94s cliff to T=120s with healthy heartbeats and an
    //    unrelated runtime (pi) becoming ready at T=60s.
    for (let elapsed = 15_000; elapsed <= 105_000; elapsed += 15_000) {
      await vi.advanceTimersByTimeAsync(15_000);
      await h.sendHeartbeat();
      if (elapsed === 60_000) {
        await h.sendDiagnostics(
          makeDiagnostics({
            codexReady: true,
            antigravityStatus: "error",
            piReady: true,
          }),
        );
      }
      await flushIO(4);
    }
    await vi.advanceTimersByTimeAsync(15_000);
    await h.sendHeartbeat();
    await flushIO(4);

    expect(
      h.logs.find(
        (entry) => entry.event === "manager.restart_restore_completed",
      )?.fields,
    ).toMatchObject({
      restoredCount: 2,
      offlineCount: 7,
      runtimeUnavailableCount: 7,
      failedCount: 0,
    });
    expect(
      h.logs.filter(
        (entry) => entry.event === "manager.restart_restore_failed",
      ),
    ).toHaveLength(0);
    expect(h.conflictCount()).toBe(0);
    for (const key of agIdleKeys) {
      expect(
        h.residencyWrites.filter((write) => write.contextKey === key),
      ).toHaveLength(0);
    }

    // 5. At T=120s (>94s), Antigravity becomes ready with offered models.
    const scansBeforeRecovery = h.waitingScans();
    await h.sendDiagnostics(
      makeDiagnostics({
        codexReady: true,
        antigravityStatus: "ready",
        piReady: true,
      }),
    );
    const agInputIds = [
      "msg-run-ag-1",
      "msg-steer-ag-pre",
      "msg-steer-ag-current",
    ];
    await waitUntil(async () => {
      const idleStatuses = await Promise.all(
        agIdleKeys.map((_, idx) =>
          h.application.agentManager.getContextStatus(
            refOf(`agent-ag-idle-${idx + 1}`, `room-ag-${idx + 1}`),
          ),
        ),
      );
      return (
        idleStatuses.every((status) => status === "active") &&
        agInputIds.every((id) =>
          h.finishedRuns.some((entry) => entry.inputIds.includes(id)),
        )
      );
    }, "antigravity idle contexts restored and all queued/steered runs completed");
    await flushIO(4);

    // Every idle Antigravity context restores immediately and exact-once.
    for (const [idx, key] of agIdleKeys.entries()) {
      expect(
        await h.application.agentManager.getContextStatus(
          refOf(`agent-ag-idle-${idx + 1}`, `room-ag-${idx + 1}`),
        ),
      ).toBe("active");
      expect(
        h.residencyWrites.filter(
          (write) =>
            write.contextKey === key && write.targetResidency === "active",
        ),
      ).toHaveLength(1);
    }

    // Every single Antigravity input ID executes exact-once on Antigravity with real delivered prompt content and without model switch.
    expect(h.waitingScans()).toBe(scansBeforeRecovery);
    const agExpectedDeliveries = [
      {
        inputId: "msg-run-ag-1",
        expectedText: "Queued prompt for agent-ag-queued",
      },
      {
        inputId: "msg-steer-ag-pre",
        expectedText:
          "Pre-restart steered prompt for agent-ag-pre-steered [steer-ag-pre]",
      },
      {
        inputId: "msg-steer-ag-current",
        expectedText: "Current-epoch Antigravity steer [msg-steer-ag-current]",
      },
    ];
    for (const { inputId, expectedText } of agExpectedDeliveries) {
      const startsForInput = h.operationStarts.filter((op) =>
        op.deliveredText.includes(expectedText),
      );
      expect(startsForInput).toEqual([
        expect.objectContaining({
          runtimeType: "antigravity",
          model: ANTIGRAVITY_MODEL,
        }),
      ]);
      const finishesForInput = h.finishedRuns.filter((entry) =>
        entry.inputIds.includes(inputId),
      );
      expect(finishesForInput).toEqual([
        expect.objectContaining({
          inputIds: [inputId],
          terminal: expect.objectContaining({ type: "succeeded" }),
        }),
      ]);
    }
    expect(h.runStatusCounts()).toEqual({
      queued: 0,
      running: 0,
      succeeded: 5,
      failed: 0,
      canceled: 0,
    });
    expect(h.waitingKeys()).toEqual([]);
    expect(
      h.logs.filter(
        (entry) => entry.event === "manager.restart_restore_failed",
      ),
    ).toHaveLength(0);
    expect(
      h.logs.filter(
        (entry) =>
          entry.event === "manager.restart_restore_deferred_restored" &&
          entry.fields.restoredCount === 4 &&
          entry.fields.failedCount === 0,
      ),
    ).toHaveLength(1);

    restoreAbort.abort();
  });

  it("scenario 2: bounds retries on continuous unavailability, fails every Antigravity queued/steered input once with structured cause while Codex queued/steered remain unblocked", async () => {
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "Date", "performance"],
    });
    const agents: AgentSpec[] = [
      {
        agentId: "agent-codex-idle",
        roomId: "room-codex-idle",
        runtimeType: "codex",
        model: "codex-default",
        initialResidency: "suspended",
      },
      {
        agentId: "agent-codex-queued",
        roomId: "room-codex-queued",
        runtimeType: "codex",
        model: "codex-default",
        initialResidency: "active",
        queuedRunId: "run-codex-ok",
      },
      {
        agentId: "agent-codex-steered",
        roomId: "room-codex-steered",
        runtimeType: "codex",
        model: "codex-default",
        initialResidency: "active",
      },
      {
        agentId: "agent-ag-idle-1",
        roomId: "room-ag-idle-1",
        runtimeType: "antigravity",
        model: ANTIGRAVITY_MODEL,
        initialResidency: "suspended",
      },
      {
        agentId: "agent-ag-idle-2",
        roomId: "room-ag-idle-2",
        runtimeType: "antigravity",
        model: ANTIGRAVITY_MODEL,
        initialResidency: "suspended",
      },
      {
        agentId: "agent-ag-queued",
        roomId: "room-ag-queued",
        runtimeType: "antigravity",
        model: ANTIGRAVITY_MODEL,
        initialResidency: "active",
        queuedRunId: "run-ag-stuck",
      },
      {
        agentId: "agent-ag-pre-steered",
        roomId: "room-ag-pre-steered",
        runtimeType: "antigravity",
        model: ANTIGRAVITY_MODEL,
        initialResidency: "active",
        preRestartSteerGroupId: "steer-ag-pre-stuck",
      },
      {
        agentId: "agent-ag-steered",
        roomId: "room-ag-steered",
        runtimeType: "antigravity",
        model: ANTIGRAVITY_MODEL,
        initialResidency: "active",
      },
    ];
    const h = await createIsolatedHarness(agents);
    cleanups.push(h.cleanup);

    const codexSteeredKey = encodeExecutionContextRef(
      refOf("agent-codex-steered", "room-codex-steered"),
    );
    const agSteeredKey = encodeExecutionContextRef(
      refOf("agent-ag-steered", "room-ag-steered"),
    );

    const restoreAbort = new AbortController();
    await h.application.startRuntimeState();
    h.addCurrentEpochSteer(
      codexSteeredKey,
      "steer-codex-ok",
      "msg-steer-codex-ok",
      "Scenario 2 Codex steer [msg-steer-codex-ok]",
    );
    h.addCurrentEpochSteer(
      agSteeredKey,
      "steer-ag-current-stuck",
      "msg-steer-ag-current-stuck",
      "Scenario 2 Antigravity steer [msg-steer-ag-current-stuck]",
    );
    await h.application.agentManager.restore();
    await h.application.restoreRecentlyUsedRuntimeContexts(restoreAbort.signal);
    await waitUntil(
      () =>
        h.finishedRuns.some((entry) =>
          entry.inputIds.includes("msg-run-codex-ok"),
        ) &&
        h.finishedRuns.some((entry) =>
          entry.inputIds.includes("msg-steer-codex-ok"),
        ),
      "codex queued and steered runs complete in scenario 2",
    );
    await flushIO(4);

    // Codex idle, queued, and steered all succeed exact-once with real delivered prompts.
    expect(
      await h.application.agentManager.getContextStatus(
        refOf("agent-codex-idle", "room-codex-idle"),
      ),
    ).toBe("active");
    for (const { inputId, expectedText } of [
      {
        inputId: "msg-run-codex-ok",
        expectedText: "Queued prompt for agent-codex-queued",
      },
      {
        inputId: "msg-steer-codex-ok",
        expectedText: "Scenario 2 Codex steer [msg-steer-codex-ok]",
      },
    ]) {
      expect(
        h.finishedRuns.filter((entry) => entry.inputIds.includes(inputId)),
      ).toEqual([
        expect.objectContaining({
          inputIds: [inputId],
          terminal: expect.objectContaining({ type: "succeeded" }),
        }),
      ]);
      expect(
        h.operationStarts.filter(
          (op) =>
            op.runtimeType === "codex" &&
            op.deliveredText.includes(expectedText),
        ),
      ).toHaveLength(1);
    }

    // Advance 810s (beyond 30+60+120+240+300 = 750s bounded retry budget) with steady heartbeats.
    for (let elapsed = 30_000; elapsed <= 810_000; elapsed += 30_000) {
      await vi.advanceTimersByTimeAsync(30_000);
      await h.sendHeartbeat();
      await flushIO(4);
    }

    const agIdleKeys = [
      encodeExecutionContextRef(refOf("agent-ag-idle-1", "room-ag-idle-1")),
      encodeExecutionContextRef(refOf("agent-ag-idle-2", "room-ag-idle-2")),
    ];
    for (const key of agIdleKeys) {
      expect(
        h.residencyWrites.filter((write) => write.contextKey === key),
      ).toHaveLength(0);
    }
    expect(
      h.logs.filter(
        (entry) => entry.event === "manager.restart_restore_failed",
      ),
    ).toHaveLength(0);

    // Every Antigravity input ID failed exact-once with structured recoverable cause.
    const expectedTerminal = {
      type: "failed",
      error: "Runtime activation failed",
      failure: {
        code: "computer_unavailable",
        runtime_type: "antigravity",
        detail:
          "stage=runtime_admission; code=runtime_not_ready; error=LocalRuntimeAdmissionUnavailableError; status=error; reason=RUNTIME_DIAGNOSTIC_FAILED",
      },
    };
    for (const inputId of [
      "msg-run-ag-stuck",
      "msg-steer-ag-pre-stuck",
      "msg-steer-ag-current-stuck",
    ]) {
      expect(
        h.finishedRuns.filter((entry) => entry.inputIds.includes(inputId)),
      ).toEqual([
        expect.objectContaining({
          inputIds: [inputId],
          terminal: expectedTerminal,
        }),
      ]);
      expect(
        h.operationStarts.filter((op) => op.runtimeType === "antigravity"),
      ).toHaveLength(0);
    }

    expect(h.runStatusCounts()).toEqual({
      queued: 0,
      running: 0,
      succeeded: 2,
      failed: 3,
      canceled: 0,
    });
    expect(
      h.operationStarts.filter((op) => op.runtimeType === "antigravity"),
    ).toHaveLength(0);
    expect(h.waitingKeys()).toEqual([]);
    expect(
      h.logs.filter(
        (entry) =>
          entry.event === "activation.restore_suspended" &&
          entry.fields.reason === "retry_exhausted",
      ),
    ).toHaveLength(3);

    const activationLogsBeforeQuietCheck = h.logs.filter(
      (entry) =>
        entry.event === "activation.started" ||
        entry.event === "activation.restore_deferred" ||
        entry.event === "activation.after_queued_input_failed",
    ).length;
    const residencyWritesBeforeQuietCheck = h.residencyWrites.length;

    await h.application.runWakes!.scanNow();
    await vi.advanceTimersByTimeAsync(300_000);
    await h.sendHeartbeat();
    await h.application.runWakes!.scanNow();
    await flushIO(4);

    expect(
      h.logs.filter(
        (entry) =>
          entry.event === "activation.started" ||
          entry.event === "activation.restore_deferred" ||
          entry.event === "activation.after_queued_input_failed",
      ).length,
    ).toBe(activationLogsBeforeQuietCheck);
    expect(h.residencyWrites.length).toBe(residencyWritesBeforeQuietCheck);

    restoreAbort.abort();
  });

  it("P1-1: aborts old retry-exhaustion sweep before killing a newly queued Run when runtime recovers mid-sweep", async () => {
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "Date", "performance"],
    });
    const finishGate = deferredSignal();
    const finishStarted = deferredSignal();
    let interceptedRunA = false;

    const agRef = refOf("agent-ag-p1-1", "room-ag-p1-1");
    const agKey = encodeExecutionContextRef(agRef);
    const h = await createIsolatedHarness(
      [
        {
          agentId: "agent-ag-p1-1",
          roomId: "room-ag-p1-1",
          runtimeType: "antigravity",
          model: ANTIGRAVITY_MODEL,
          initialResidency: "active",
          queuedRunId: "run-ag-old-A",
        },
      ],
      {
        onFinishRun: async (body, execute) => {
          if (body.run_id === "run-ag-old-A" && !interceptedRunA) {
            interceptedRunA = true;
            finishStarted.resolve();
            await finishGate.promise;
          }
          return execute();
        },
      },
    );
    cleanups.push(h.cleanup);

    await h.application.startRuntimeState();
    await h.application.agentManager.restore();

    // Advance through the 5 bounded retries (30+60+120+240+300 = 750s) until
    // retry exhaustion starts failing old Run A.
    for (let elapsed = 30_000; elapsed <= 750_000; elapsed += 30_000) {
      await vi.advanceTimersByTimeAsync(30_000);
      await h.sendHeartbeat();
      await flushIO(4);
      if (interceptedRunA) break;
    }
    await finishStarted.promise;

    // While finishRun(A) is in flight, Antigravity recovers AND new Run B arrives!
    await vi.advanceTimersByTimeAsync(1_000);
    await h.sendDiagnostics(
      makeDiagnostics({ codexReady: true, antigravityStatus: "ready" }),
    );
    h.enqueueRun(agKey, "run-ag-new-B", "msg-run-ag-new-B");
    h.application.runWakes!.wake(agKey, "queued");
    finishGate.resolve();

    await waitUntil(
      () =>
        h.finishedRuns.some((entry) =>
          entry.inputIds.includes("msg-run-ag-new-B"),
        ),
      "new Run B completes on recovered runtime",
    );
    await flushIO(4);

    // Old Run A failed with computer_unavailable, while Run B executed exact-once and succeeded!
    expect(
      h.finishedRuns.filter((entry) => entry.runId === "run-ag-old-A"),
    ).toEqual([
      expect.objectContaining({
        runId: "run-ag-old-A",
        terminal: expect.objectContaining({
          type: "failed",
          failure: expect.objectContaining({ code: "computer_unavailable" }),
        }),
      }),
    ]);
    expect(
      h.finishedRuns.filter((entry) => entry.runId === "run-ag-new-B"),
    ).toEqual([
      expect.objectContaining({
        runId: "run-ag-new-B",
        inputIds: ["msg-run-ag-new-B"],
        terminal: expect.objectContaining({ type: "succeeded" }),
      }),
    ]);
    expect(
      h.operationStarts.filter((op) =>
        op.deliveredText.includes("msg-run-ag-new-B"),
      ),
    ).toEqual([
      expect.objectContaining({
        runtimeType: "antigravity",
        model: ANTIGRAVITY_MODEL,
      }),
    ]);
    expect(h.runStatusCounts()).toEqual({
      queued: 0,
      running: 0,
      succeeded: 1,
      failed: 1,
      canceled: 0,
    });
    expect(
      h.residencyWrites.filter(
        (write) =>
          write.contextKey === agKey && write.targetResidency === "suspended",
      ),
    ).toHaveLength(0);
    expect(h.waitingKeys()).toEqual([]);
  });

  it("P1-2: treats ready with explicit empty model catalog (models: []) as unavailable until catalog populates without triggering model_not_offered", async () => {
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "Date", "performance"],
    });
    const h = await createIsolatedHarness([
      {
        agentId: "agent-ag-idle-empty-cat",
        roomId: "room-ag-idle-empty-cat",
        runtimeType: "antigravity",
        model: ANTIGRAVITY_MODEL,
        initialResidency: "suspended",
      },
      {
        agentId: "agent-ag-queued-empty-cat",
        roomId: "room-ag-queued-empty-cat",
        runtimeType: "antigravity",
        model: ANTIGRAVITY_MODEL,
        initialResidency: "active",
        queuedRunId: "run-ag-empty-cat",
      },
    ]);
    cleanups.push(h.cleanup);

    const restoreAbort = new AbortController();
    await h.application.startRuntimeState();
    await h.application.agentManager.restore();
    await h.application.restoreRecentlyUsedRuntimeContexts(restoreAbort.signal);
    await flushIO(4);

    // At T=120s, Antigravity transitions error -> ready + models: [] (empty catalog).
    await vi.advanceTimersByTimeAsync(120_000);
    await h.sendHeartbeat();
    await h.sendDiagnostics(
      makeDiagnostics({
        codexReady: true,
        antigravityStatus: "ready_empty_catalog",
      }),
    );
    await flushIO(6);

    expect(
      h.gateway.isLocalRuntimeExecutionReady(COMPUTER_ID, "antigravity"),
    ).toBe(false);
    // Queued Run must NOT have been killed with model_not_offered!
    expect(h.finishedRuns).toEqual([]);
    expect(
      h.logs.filter(
        (entry) => entry.event === "manager.restart_restore_failed",
      ),
    ).toHaveLength(0);
    expect(
      await h.application.agentManager.getContextStatus(
        refOf("agent-ag-idle-empty-cat", "room-ag-idle-empty-cat"),
      ),
    ).toBeNull();

    // At T=150s, models populate -> both idle context and queued Run recover exact-once!
    await vi.advanceTimersByTimeAsync(30_000);
    await h.sendHeartbeat();
    await h.sendDiagnostics(
      makeDiagnostics({
        codexReady: true,
        antigravityStatus: "ready",
      }),
    );
    await waitUntil(
      async () =>
        (await h.application.agentManager.getContextStatus(
          refOf("agent-ag-idle-empty-cat", "room-ag-idle-empty-cat"),
        )) === "active" &&
        h.finishedRuns.some((entry) => entry.runId === "run-ag-empty-cat"),
      "idle context restored and queued run completed after catalog populated",
    );
    await flushIO(4);

    expect(
      h.finishedRuns.filter((entry) => entry.runId === "run-ag-empty-cat"),
    ).toEqual([
      expect.objectContaining({
        runId: "run-ag-empty-cat",
        inputIds: ["msg-run-ag-empty-cat"],
        terminal: expect.objectContaining({ type: "succeeded" }),
      }),
    ]);
    expect(
      h.operationStarts.filter((op) =>
        op.deliveredText.includes(
          "Queued prompt for agent-ag-queued-empty-cat",
        ),
      ),
    ).toHaveLength(1);
    expect(h.runStatusCounts()).toEqual({
      queued: 0,
      running: 0,
      succeeded: 1,
      failed: 0,
      canceled: 0,
    });
    expect(h.waitingKeys()).toEqual([]);

    restoreAbort.abort();
  });

  it("P1-3: preserves claim_id and reconciles before suspending when claimRun commits on TeamHub but its response is lost during failPendingRuns", async () => {
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "Date", "performance"],
    });
    const observedClaimIds: string[] = [];
    let droppedResponses = 0;

    const agRef = refOf("agent-ag-p1-3", "room-ag-p1-3");
    const agKey = encodeExecutionContextRef(agRef);
    const h = await createIsolatedHarness(
      [
        {
          agentId: "agent-ag-p1-3",
          roomId: "room-ag-p1-3",
          runtimeType: "antigravity",
          model: ANTIGRAVITY_MODEL,
          initialResidency: "active",
          queuedRunId: "run-ag-lost-ack",
        },
      ],
      {
        onClaimRun: async (body, execute) => {
          observedClaimIds.push(body.claim_id);
          // Execute the server-side commit FIRST so the Run moves queued -> running
          // with body.claim_id, then drop the HTTP response twice!
          const result = await execute();
          if (result.claimed && droppedResponses < 2) {
            droppedResponses += 1;
            throw new TeamHubRuntimeStateError(
              null,
              "Connection reset after server committed claim",
              undefined,
              true,
              true,
            );
          }
          return result;
        },
      },
    );
    cleanups.push(h.cleanup);

    await h.application.startRuntimeState();
    await h.application.agentManager.restore();

    // Advance to retry exhaustion (750s): first claimRun commits Run as running,
    // drops response -> Context must NOT suspend while claim is unconfirmed!
    for (let elapsed = 30_000; elapsed <= 750_000; elapsed += 30_000) {
      await vi.advanceTimersByTimeAsync(30_000);
      await h.sendHeartbeat();
      await flushIO(4);
    }
    await waitUntil(
      () => droppedResponses >= 1,
      "first unconfirmed claim response dropped",
    );

    expect(droppedResponses).toBe(1);
    expect(h.runs.get("run-ag-lost-ack")?.status).toBe("running");
    expect(
      h.residencyWrites.filter(
        (write) =>
          write.contextKey === agKey && write.targetResidency === "suspended",
      ),
    ).toHaveLength(0);

    // Advance through reconciliation retries (1s -> drop #2, 2s -> succeeds with same claim_id!).
    await vi.advanceTimersByTimeAsync(1_000);
    await waitUntil(
      () => droppedResponses >= 2,
      "second unconfirmed claim response dropped",
    );
    await flushIO(4);
    expect(droppedResponses).toBe(2);
    expect(h.runs.get("run-ag-lost-ack")?.status).toBe("running");
    expect(
      h.residencyWrites.filter(
        (write) =>
          write.contextKey === agKey && write.targetResidency === "suspended",
      ),
    ).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(2_000);
    await waitUntil(
      () => h.runs.get("run-ag-lost-ack")?.status === "failed",
      "unconfirmed claim reconciled and finished as failed",
    );
    await flushIO(4);

    // All three reconciliation attempts used the EXACT same claim_id!
    expect(observedClaimIds.length).toBeGreaterThanOrEqual(3);
    expect(observedClaimIds[0]).toBeTruthy();
    expect(observedClaimIds[1]).toBe(observedClaimIds[0]);
    expect(observedClaimIds[2]).toBe(observedClaimIds[0]);

    expect(
      h.finishedRuns.filter((entry) => entry.runId === "run-ag-lost-ack"),
    ).toEqual([
      expect.objectContaining({
        runId: "run-ag-lost-ack",
        inputIds: ["msg-run-ag-lost-ack"],
        terminal: expect.objectContaining({
          type: "failed",
          failure: expect.objectContaining({
            code: "computer_unavailable",
            runtime_type: "antigravity",
          }),
        }),
      }),
    ]);
    // Only AFTER finishing the Run did the Context suspend cleanly.
    expect(
      h.residencyWrites.filter(
        (write) =>
          write.contextKey === agKey && write.targetResidency === "suspended",
      ),
    ).toHaveLength(1);
    expect(h.waitingKeys()).toEqual([]);
  });

  it("P2-4: does not roll back suspended or unbind when a queued wake arrives during failing presence preparation on a suspended Context", async () => {
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "Date", "performance"],
    });
    const mcpGate = deferredSignal();
    const mcpStarted = deferredSignal();
    let mcpCalls = 0;

    const codexRef = refOf("agent-codex-p2-4", "room-codex-p2-4");
    const codexKey = encodeExecutionContextRef(codexRef);
    const h = await createIsolatedHarness(
      [
        {
          agentId: "agent-codex-p2-4",
          roomId: "room-codex-p2-4",
          runtimeType: "codex",
          model: "codex-default",
          initialResidency: "suspended",
        },
      ],
      {
        mcpContextResolver: {
          resolve: async () => {
            mcpCalls += 1;
            if (mcpCalls === 1) {
              mcpStarted.resolve();
              await mcpGate.promise;
              throw new TeamHubMcpContextResolverError("resolver_unavailable");
            }
            return {};
          },
        },
      },
    );
    cleanups.push(h.cleanup);

    await h.application.startRuntimeState();
    await h.application.agentManager.restore();

    // Presence preparation starts on the suspended Context and blocks inside MCP resolution.
    h.application.prepareRuntimeContextForPresence(codexKey);
    await mcpStarted.promise;

    // While presence holds the per-Context lock, a real queued Run arrives and wakes the Context.
    h.enqueueRun(codexKey, "run-codex-p2-4", "msg-run-codex-p2-4");
    h.application.runWakes!.wake(codexKey, "queued");
    await flushIO(2);

    // Presence preparation fails -> must NOT suspend or unbind; queued input takes over!
    mcpGate.resolve();
    await waitUntil(
      () =>
        h.finishedRuns.some((entry) =>
          entry.inputIds.includes("msg-run-codex-p2-4"),
        ),
      "queued input runs after failing presence preparation without suspend thrash",
    );
    await flushIO(4);

    expect(
      h.residencyWrites.filter(
        (write) =>
          write.contextKey === codexKey &&
          write.targetResidency === "suspended",
      ),
    ).toHaveLength(0);
    expect(
      h.finishedRuns.filter((entry) => entry.runId === "run-codex-p2-4"),
    ).toEqual([
      expect.objectContaining({
        runId: "run-codex-p2-4",
        inputIds: ["msg-run-codex-p2-4"],
        terminal: expect.objectContaining({ type: "succeeded" }),
      }),
    ]);
    expect(
      h.operationStarts.filter((op) =>
        op.deliveredText.includes("msg-run-codex-p2-4"),
      ),
    ).toHaveLength(1);
    expect(h.runStatusCounts()).toEqual({
      queued: 0,
      running: 0,
      succeeded: 1,
      failed: 0,
      canceled: 0,
    });
  });

  it("P2-5: re-parks an idle Context when Antigravity degrades during claimByKey and activates it once Antigravity recovers at T=120s", async () => {
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "Date", "performance"],
    });
    const agRef = refOf("agent-ag-p2-5", "room-ag-p2-5");
    const agKey = encodeExecutionContextRef(agRef);
    let degradedMidClaim = false;
    let armDegrade = false;
    const triggerDegradeRef: { current?: () => Promise<void> } = {};

    const h = await createIsolatedHarness(
      [
        {
          agentId: "agent-ag-p2-5",
          roomId: "room-ag-p2-5",
          runtimeType: "antigravity",
          model: ANTIGRAVITY_MODEL,
          initialResidency: "suspended",
        },
      ],
      {
        initialAntigravityStatus: "ready",
        onGetContext: async (contextKey, execute) => {
          if (armDegrade && contextKey === agKey && !degradedMidClaim) {
            degradedMidClaim = true;
            await triggerDegradeRef.current?.();
          }
          return execute();
        },
      },
    );
    cleanups.push(h.cleanup);

    triggerDegradeRef.current = async () => {
      await h.sendDiagnostics(
        makeDiagnostics({ codexReady: true, antigravityStatus: "error" }),
      );
    };

    const restoreAbort = new AbortController();
    await h.application.startRuntimeState();
    await h.application.agentManager.restore();
    armDegrade = true;
    await h.application.restoreRecentlyUsedRuntimeContexts(restoreAbort.signal);
    await flushIO(4);

    // Mid-claim degradation must park (NOT skip permanently).
    expect(degradedMidClaim).toBe(true);
    expect(
      h.logs.find(
        (entry) => entry.event === "manager.restart_restore_completed",
      )?.fields,
    ).toMatchObject({
      restoredCount: 0,
      skippedCount: 0,
      offlineCount: 1,
      runtimeUnavailableCount: 1,
      failedCount: 0,
    });
    expect(await h.application.agentManager.getContextStatus(agRef)).toBeNull();

    // At T=120s, Antigravity recovers -> re-parked Context activates immediately and once.
    await vi.advanceTimersByTimeAsync(120_000);
    await h.sendHeartbeat();
    await h.sendDiagnostics(
      makeDiagnostics({ codexReady: true, antigravityStatus: "ready" }),
    );
    await waitUntil(
      async () =>
        (await h.application.agentManager.getContextStatus(agRef)) === "active",
      "mid-claim degraded context activates on recovery",
    );
    await flushIO(4);

    expect(
      h.residencyWrites.filter(
        (write) =>
          write.contextKey === agKey && write.targetResidency === "active",
      ),
    ).toHaveLength(1);
    restoreAbort.abort();
  });

  it("P2-6: wakes immediately when Antigravity becomes ready while retry 4 is awaiting getContext instead of waiting a full 300s backoff", async () => {
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "Date", "performance"],
    });
    const agRef = refOf("agent-ag-p2-6", "room-ag-p2-6");
    const agKey = encodeExecutionContextRef(agRef);
    const readGate = deferredSignal();
    const readPaused = deferredSignal();
    let holdNextGetContext = false;
    let pausedOnce = false;

    const h = await createIsolatedHarness(
      [
        {
          agentId: "agent-ag-p2-6",
          roomId: "room-ag-p2-6",
          runtimeType: "antigravity",
          model: ANTIGRAVITY_MODEL,
          initialResidency: "active",
          queuedRunId: "run-ag-p2-6",
        },
      ],
      {
        onGetContext: async (contextKey, execute) => {
          if (contextKey === agKey && holdNextGetContext && !pausedOnce) {
            pausedOnce = true;
            readPaused.resolve();
            await readGate.promise;
            // Throw a retryable transport error after ready arrived so retry 4
            // reaches #scheduleRestoreRetry while #deferredContextRestores is
            // empty and MUST trigger immediate retry rather than sleeping 300s!
            throw new TeamHubRuntimeStateError(
              503,
              "transient getContext failure after ready wake",
              undefined,
              true,
            );
          }
          return execute();
        },
      },
    );
    cleanups.push(h.cleanup);

    await h.application.startRuntimeState();
    await h.application.agentManager.restore();

    // Advance 30+60+120 = 210s (retries 1, 2, 3 complete; retry 4 is scheduled for T=450s).
    for (let elapsed = 30_000; elapsed <= 210_000; elapsed += 30_000) {
      await vi.advanceTimersByTimeAsync(30_000);
      await h.sendHeartbeat();
      await flushIO(4);
    }

    // Arm getContext gate right before retry 4 fires at T=450s (+240s).
    holdNextGetContext = true;
    await vi.advanceTimersByTimeAsync(240_000);
    await readPaused.promise;

    // Antigravity becomes ready WHILE retry 4 is paused inside getContext and
    // #deferredContextRestores is empty!
    await h.sendDiagnostics(
      makeDiagnostics({ codexReady: true, antigravityStatus: "ready" }),
    );
    // Simulate stale error or normal continuation after read resumes; either way
    // recovery must happen immediately at T=450s (zero extra timer advance!).
    readGate.resolve();

    await waitUntil(
      () =>
        h.finishedRuns.some((entry) =>
          entry.inputIds.includes("msg-run-ag-p2-6"),
        ),
      "run recovers immediately at T=450s without waiting 300s",
    );
    await flushIO(4);

    expect(
      h.finishedRuns.filter((entry) => entry.runId === "run-ag-p2-6"),
    ).toEqual([
      expect.objectContaining({
        runId: "run-ag-p2-6",
        inputIds: ["msg-run-ag-p2-6"],
        terminal: expect.objectContaining({ type: "succeeded" }),
      }),
    ]);
    expect(
      h.operationStarts.filter((op) =>
        op.deliveredText.includes("Queued prompt for agent-ag-p2-6"),
      ),
    ).toHaveLength(1);
    expect(h.runStatusCounts()).toEqual({
      queued: 0,
      running: 0,
      succeeded: 1,
      failed: 0,
      canceled: 0,
    });
  });

  it("P2-7: isolates retry budgets across error categories so 5 prior transient MCP errors do not exhaust Antigravity admission retries at T=31s", async () => {
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "Date", "performance"],
    });
    let mcpAttempts = 0;
    const degradeAfterFifthMcpRef: { current?: () => Promise<void> } = {};

    const h = await createIsolatedHarness(
      [
        {
          agentId: "agent-ag-p2-7",
          roomId: "room-ag-p2-7",
          runtimeType: "antigravity",
          model: ANTIGRAVITY_MODEL,
          initialResidency: "active",
          queuedRunId: "run-ag-p2-7",
        },
      ],
      {
        initialAntigravityStatus: "ready",
        mcpContextResolver: {
          resolve: async () => {
            mcpAttempts += 1;
            if (mcpAttempts <= 5) {
              if (mcpAttempts === 5) {
                await degradeAfterFifthMcpRef.current?.();
              }
              throw new TeamHubMcpContextResolverError("resolver_unavailable");
            }
            return {};
          },
        },
      },
    );
    cleanups.push(h.cleanup);

    degradeAfterFifthMcpRef.current = async () => {
      await h.sendDiagnostics(
        makeDiagnostics({ codexReady: true, antigravityStatus: "error" }),
      );
    };

    await h.application.startRuntimeState();
    await h.application.agentManager.restore();

    // Advance 1+2+4+8+16 = 31s -> 5 MCP failures complete (T=0,1,3,7,15s), then
    // attempt 6 at T=31s hits the 1st LocalRuntimeAdmissionUnavailableError.
    await vi.advanceTimersByTimeAsync(31_000);
    await h.sendHeartbeat();
    await waitUntil(
      () =>
        h.logs.some(
          (entry) =>
            entry.event === "activation.restore_deferred" &&
            entry.fields.retryDelayMs === 30_000,
        ),
      "first runtime admission retry scheduled with 30s backoff after 5 MCP errors",
    );
    await flushIO(4);

    expect(mcpAttempts).toBe(5);
    expect(
      h.logs.some(
        (entry) =>
          entry.event === "activation.restore_deferred" &&
          entry.fields.retryDelayMs === 30_000,
      ),
    ).toBe(true);
    // Must NOT have exhausted and killed the Run on the 1st admission failure!
    expect(h.finishedRuns).toEqual([]);
    expect(
      h.logs.filter(
        (entry) =>
          entry.event === "activation.restore_suspended" &&
          entry.fields.reason === "retry_exhausted",
      ),
    ).toHaveLength(0);

    // At T=120s, Antigravity becomes ready -> Run executes and succeeds exact-once!
    await vi.advanceTimersByTimeAsync(89_000);
    await h.sendHeartbeat();
    await h.sendDiagnostics(
      makeDiagnostics({ codexReady: true, antigravityStatus: "ready" }),
    );
    await waitUntil(
      () =>
        h.finishedRuns.some((entry) =>
          entry.inputIds.includes("msg-run-ag-p2-7"),
        ),
      "run recovers after MCP retries followed by runtime unavailability",
    );
    await flushIO(4);

    // Activation + turn preflight resolve MCP after Antigravity recovers.
    expect(mcpAttempts).toBeGreaterThanOrEqual(6);
    expect(
      h.finishedRuns.filter((entry) => entry.runId === "run-ag-p2-7"),
    ).toEqual([
      expect.objectContaining({
        runId: "run-ag-p2-7",
        inputIds: ["msg-run-ag-p2-7"],
        terminal: expect.objectContaining({ type: "succeeded" }),
      }),
    ]);
    expect(
      h.operationStarts.filter((op) =>
        op.deliveredText.includes("Queued prompt for agent-ag-p2-7"),
      ),
    ).toHaveLength(1);
    expect(h.runStatusCounts()).toEqual({
      queued: 0,
      running: 0,
      succeeded: 1,
      failed: 0,
      canceled: 0,
    });
  });

  it("P2-8: authentication_required settles orphaned current-epoch steers, halts RunWakeDispatcher loops, and recovers cleanly after re-authentication", async () => {
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "Date", "performance"],
    });
    const agRef = refOf("agent-ag-p2-8", "room-ag-p2-8");
    const agKey = encodeExecutionContextRef(agRef);
    const h = await createIsolatedHarness(
      [
        {
          agentId: "agent-ag-p2-8",
          roomId: "room-ag-p2-8",
          runtimeType: "antigravity",
          model: ANTIGRAVITY_MODEL,
          initialResidency: "active",
        },
      ],
      { initialAntigravityStatus: "authentication_required" },
    );
    cleanups.push(h.cleanup);

    await h.application.startRuntimeState();
    await h.application.agentManager.restore().catch(() => undefined);
    // Insert current-epoch orphaned steer AFTER startEpoch and deliver its
    // real-time wake hint (matching TeamHub post-epoch steer delivery). On a
    // warm active Context whose cached sequence predates arrival, Round 1
    // abandons without post-start widening and refreshes the boundary before
    // the controlled 1s backoff retry settles the steer.
    h.addCurrentEpochSteer(
      agKey,
      "steer-ag-auth-orphaned",
      "msg-steer-ag-auth-orphaned",
      "Orphaned steer under auth failure [msg-steer-ag-auth-orphaned]",
    );
    h.application.runWakes!.wake(agKey, "steered");
    await flushIO(6);
    await vi.advanceTimersByTimeAsync(1_500);
    await waitUntil(
      () =>
        h.finishedRuns.some((entry) =>
          entry.inputIds.includes("msg-steer-ag-auth-orphaned"),
        ),
      "orphaned steer failed with authentication_required",
    );
    await flushIO(4);

    // Orphaned steer was converted and failed exact-once with authentication_required.
    expect(
      h.finishedRuns.filter((entry) =>
        entry.inputIds.includes("msg-steer-ag-auth-orphaned"),
      ),
    ).toEqual([
      expect.objectContaining({
        inputIds: ["msg-steer-ag-auth-orphaned"],
        terminal: {
          type: "failed",
          error: "Runtime activation failed",
          failure: {
            code: "authentication_required",
            runtime_type: "antigravity",
          },
        },
      }),
    ]);
    // Waiting contexts drained to empty -> RunWakeDispatcher stops looping!
    expect(h.waitingKeys()).toEqual([]);

    const authFailureLogsBefore = h.logs.filter(
      (entry) => entry.event === "activation.failed",
    ).length;
    for (let elapsed = 60_000; elapsed <= 810_000; elapsed += 60_000) {
      await vi.advanceTimersByTimeAsync(60_000);
      await h.sendHeartbeat();
      await h.application.runWakes!.scanNow();
      await flushIO(2);
    }
    expect(
      h.logs.filter((entry) => entry.event === "activation.failed").length,
    ).toBe(authFailureLogsBefore);

    // Re-authentication recovers cleanly for subsequent input!
    await h.sendDiagnostics(
      makeDiagnostics({ codexReady: true, antigravityStatus: "ready" }),
    );
    h.enqueueRun(agKey, "run-ag-after-reauth", "msg-run-ag-after-reauth");
    h.application.runWakes!.wake(agKey, "queued");
    await waitUntil(
      () =>
        h.finishedRuns.some((entry) =>
          entry.inputIds.includes("msg-run-ag-after-reauth"),
        ),
      "post-reauth input succeeds cleanly",
    );
    await flushIO(4);

    expect(
      h.finishedRuns.filter((entry) => entry.runId === "run-ag-after-reauth"),
    ).toEqual([
      expect.objectContaining({
        runId: "run-ag-after-reauth",
        inputIds: ["msg-run-ag-after-reauth"],
        terminal: expect.objectContaining({ type: "succeeded" }),
      }),
    ]);
    expect(
      h.operationStarts.filter((op) =>
        op.deliveredText.includes("msg-run-ag-after-reauth"),
      ),
    ).toEqual([
      expect.objectContaining({
        runtimeType: "antigravity",
        model: ANTIGRAVITY_MODEL,
      }),
    ]);
    expect(h.runStatusCounts()).toEqual({
      queued: 0,
      running: 0,
      succeeded: 1,
      failed: 1,
      canceled: 0,
    });
  });

  // ---------------------------------------------------------------------------
  // Round 2 Blind-Review Regression Suite (5 P1 + 5 P2)
  // ---------------------------------------------------------------------------

  it("Round 2 P1-1: inline authentication_required sweep aborts before killing Run B enqueued after re-auth while finishRun(A) is blocked", async () => {
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "Date", "performance"],
    });
    const finishGate = deferredSignal();
    const finishStarted = deferredSignal();
    let interceptedRunA = false;

    const agRef = refOf("agent-ag-r2-p1-1", "room-ag-r2-p1-1");
    const agKey = encodeExecutionContextRef(agRef);
    const h = await createIsolatedHarness(
      [
        {
          agentId: "agent-ag-r2-p1-1",
          roomId: "room-ag-r2-p1-1",
          runtimeType: "antigravity",
          model: ANTIGRAVITY_MODEL,
          initialResidency: "active",
          queuedRunId: "run-ag-auth-A",
        },
      ],
      {
        initialAntigravityStatus: "authentication_required",
        onFinishRun: async (body, execute) => {
          if (body.run_id === "run-ag-auth-A" && !interceptedRunA) {
            interceptedRunA = true;
            finishStarted.resolve();
            await finishGate.promise;
          }
          return execute();
        },
      },
    );
    cleanups.push(h.cleanup);

    await h.application.startRuntimeState();
    const restorePromise = h.application.agentManager
      .restore()
      .catch(() => undefined);
    await finishStarted.promise;

    // While inline finishRun(A) is blocked, user re-authenticates AND Run B arrives!
    await h.sendDiagnostics(
      makeDiagnostics({ codexReady: true, antigravityStatus: "ready" }),
    );
    h.enqueueRun(
      agKey,
      "run-ag-auth-B",
      "msg-run-ag-auth-B",
      "Post-reauth prompt B [msg-run-ag-auth-B]",
    );
    h.application.runWakes!.wake(agKey, "queued");
    finishGate.resolve();
    await restorePromise;

    await waitUntil(
      () =>
        h.finishedRuns.some((entry) =>
          entry.inputIds.includes("msg-run-ag-auth-B"),
        ),
      "Run B completes after re-auth instead of being killed by stale auth sweep",
    );
    await flushIO(4);

    expect(
      h.finishedRuns.filter((entry) => entry.runId === "run-ag-auth-A"),
    ).toEqual([
      expect.objectContaining({
        runId: "run-ag-auth-A",
        terminal: expect.objectContaining({
          type: "failed",
          failure: expect.objectContaining({ code: "authentication_required" }),
        }),
      }),
    ]);
    expect(
      h.finishedRuns.filter((entry) => entry.runId === "run-ag-auth-B"),
    ).toEqual([
      expect.objectContaining({
        runId: "run-ag-auth-B",
        terminal: expect.objectContaining({ type: "succeeded" }),
      }),
    ]);
    expect(
      h.operationStarts.filter((op) =>
        op.deliveredText.includes("Post-reauth prompt B [msg-run-ag-auth-B]"),
      ),
    ).toHaveLength(1);
    expect(h.runStatusCounts()).toEqual({
      queued: 0,
      running: 0,
      succeeded: 1,
      failed: 1,
      canceled: 0,
    });
  });

  it("Round 2 P1-2: real steered input during lost-ack exhaustion reconciliation aborts old batch without killing the new steer, while fallback scans do not falsely abort", async () => {
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "Date", "performance"],
    });
    let droppedClaim = false;

    const agRef = refOf("agent-ag-r2-p1-2", "room-ag-r2-p1-2");
    const agKey = encodeExecutionContextRef(agRef);
    const h = await createIsolatedHarness(
      [
        {
          agentId: "agent-ag-r2-p1-2",
          roomId: "room-ag-r2-p1-2",
          runtimeType: "antigravity",
          model: ANTIGRAVITY_MODEL,
          initialResidency: "active",
          queuedRunId: "run-ag-r2-p1-2-A",
        },
      ],
      {
        onClaimRun: async (body, execute) => {
          const result = await execute();
          if (result.claimed && !droppedClaim) {
            droppedClaim = true;
            throw new TeamHubRuntimeStateError(
              null,
              "Lost claim ack at T=750s",
              undefined,
              true,
              true,
            );
          }
          return result;
        },
      },
    );
    cleanups.push(h.cleanup);

    await h.application.startRuntimeState();
    await h.application.agentManager.restore();

    // Advance to T=750s so exhaustion claims Run A and loses its ack.
    for (let elapsed = 30_000; elapsed <= 750_000; elapsed += 30_000) {
      await vi.advanceTimersByTimeAsync(30_000);
      await h.sendHeartbeat();
      await flushIO(4);
      if (droppedClaim) break;
    }
    await waitUntil(() => droppedClaim, "Run A claim committed and lost ack");
    expect(h.runs.get("run-ag-r2-p1-2-A")?.status).toBe("running");

    // At T=750.5s, a real new steered input arrives (with real-time wake event).
    await vi.advanceTimersByTimeAsync(500);
    h.addCurrentEpochSteer(
      agKey,
      "steer-r2-p1-2-fresh",
      "msg-steer-r2-p1-2-fresh",
      "Concurrent fresh steer S [msg-steer-r2-p1-2-fresh]",
    );
    h.application.runWakes!.wake(agKey, "steered");
    await waitUntil(
      () => h.runs.get("run-ag-r2-p1-2-A")?.status === "queued",
      "Run A requeued instead of failing fresh steer S",
    );
    await flushIO(4);

    // Neither A nor fresh steer S was falsely failed!
    expect(h.finishedRuns).toEqual([]);
    expect(h.steers.get("steer-r2-p1-2-fresh")?.settled).toBe(false);

    // Now Antigravity recovers -> both Run A and fresh steer S execute exact-once!
    await h.sendDiagnostics(
      makeDiagnostics({ codexReady: true, antigravityStatus: "ready" }),
    );
    await waitUntil(
      () =>
        h.finishedRuns.some((entry) =>
          entry.inputIds.includes("msg-run-ag-r2-p1-2-A"),
        ) &&
        h.finishedRuns.some((entry) =>
          entry.inputIds.includes("msg-steer-r2-p1-2-fresh"),
        ),
      "both Run A and concurrent fresh steer S complete after recovery",
    );
    await flushIO(4);

    expect(
      h.operationStarts.filter((op) =>
        op.deliveredText.includes("Queued prompt for agent-ag-r2-p1-2"),
      ),
    ).toHaveLength(1);
    expect(
      h.operationStarts.filter((op) =>
        op.deliveredText.includes(
          "Concurrent fresh steer S [msg-steer-r2-p1-2-fresh]",
        ),
      ),
    ).toHaveLength(1);
    expect(h.runStatusCounts()).toEqual({
      queued: 0,
      running: 0,
      succeeded: 2,
      failed: 0,
      canceled: 0,
    });
  });

  it("Round 2 P1-3: retains original claim_id across an independent HTTP 409 registration conflict after a lost claim ack so A does not strand running and block B", async () => {
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "Date", "performance"],
    });
    const observedClaimIds: string[] = [];
    let droppedAck = false;
    let returned409 = false;

    const agRef = refOf("agent-ag-r2-p1-3", "room-ag-r2-p1-3");
    const agKey = encodeExecutionContextRef(agRef);
    const h = await createIsolatedHarness(
      [
        {
          agentId: "agent-ag-r2-p1-3",
          roomId: "room-ag-r2-p1-3",
          runtimeType: "antigravity",
          model: ANTIGRAVITY_MODEL,
          initialResidency: "active",
          queuedRunId: "run-ag-r2-p1-3-A",
        },
      ],
      {
        onClaimRun: async (body, execute) => {
          observedClaimIds.push(body.claim_id);
          if (droppedAck && !returned409) {
            returned409 = true;
            // Independent request hits TeamHub run_session.go:60-61 409 conflict
            // with priorAttemptOutcomeUnknown=false.
            throw new TeamHubRuntimeStateError(
              409,
              "Agent registration is not active",
              "AGENT_RUNTIME_CONFLICT",
              false,
              false,
            );
          }
          const result = await execute();
          if (result.claimed && !droppedAck) {
            droppedAck = true;
            throw new TeamHubRuntimeStateError(
              null,
              "Lost claim ack on initial attempt",
              undefined,
              true,
              true,
            );
          }
          return result;
        },
      },
    );
    cleanups.push(h.cleanup);

    await h.application.startRuntimeState();
    await h.application.agentManager.restore();

    // Reach exhaustion at T=750s -> attempt 1 commits A and loses ack.
    for (let elapsed = 30_000; elapsed <= 750_000; elapsed += 30_000) {
      await vi.advanceTimersByTimeAsync(30_000);
      await h.sendHeartbeat();
      await flushIO(4);
      if (droppedAck) break;
    }
    await waitUntil(() => droppedAck, "initial claim ack dropped");

    // Attempt 2 at T+1s hits clean HTTP 409 -> MUST NOT discard original claim_id!
    await vi.advanceTimersByTimeAsync(1_000);
    await waitUntil(() => returned409, "second independent claim hit 409");
    await flushIO(4);
    expect(h.runs.get("run-ag-r2-p1-3-A")?.status).toBe("running");

    // Attempt 3 at T+2s retries with EXACT SAME claim_id and finishes A cleanly!
    await vi.advanceTimersByTimeAsync(2_000);
    await waitUntil(
      () => h.runs.get("run-ag-r2-p1-3-A")?.status === "failed",
      "Run A reconciled with original claim_id after 409",
    );
    await flushIO(4);

    expect(observedClaimIds.length).toBeGreaterThanOrEqual(3);
    expect(observedClaimIds[1]).toBe(observedClaimIds[0]);
    expect(observedClaimIds[2]).toBe(observedClaimIds[0]);

    // After recovery, Run B is NOT blocked by a stranded Run A and succeeds exact-once!
    await h.sendDiagnostics(
      makeDiagnostics({ codexReady: true, antigravityStatus: "ready" }),
    );
    h.enqueueRun(
      agKey,
      "run-ag-r2-p1-3-B",
      "msg-run-ag-r2-p1-3-B",
      "Unblocked Run B after 409 reconcile [msg-run-ag-r2-p1-3-B]",
    );
    h.application.runWakes!.wake(agKey, "queued");
    await waitUntil(
      () =>
        h.finishedRuns.some((entry) =>
          entry.inputIds.includes("msg-run-ag-r2-p1-3-B"),
        ),
      "Run B completes cleanly after A reconciled",
    );
    await flushIO(4);

    expect(
      h.operationStarts.filter((op) =>
        op.deliveredText.includes(
          "Unblocked Run B after 409 reconcile [msg-run-ag-r2-p1-3-B]",
        ),
      ),
    ).toHaveLength(1);
    expect(h.runStatusCounts()).toEqual({
      queued: 0,
      running: 0,
      succeeded: 1,
      failed: 1,
      canceled: 0,
    });
  });

  it("Round 2 P1-4: external suspendContext after a lost-ack exhaustion claim preserves registry-owned reconciliation so A settles and B runs cleanly", async () => {
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "Date", "performance"],
    });
    const observedClaimIds: string[] = [];
    let droppedAck = false;

    const agRef = refOf("agent-ag-r2-p1-4", "room-ag-r2-p1-4");
    const agKey = encodeExecutionContextRef(agRef);
    const h = await createIsolatedHarness(
      [
        {
          agentId: "agent-ag-r2-p1-4",
          roomId: "room-ag-r2-p1-4",
          runtimeType: "antigravity",
          model: ANTIGRAVITY_MODEL,
          initialResidency: "active",
          queuedRunId: "run-ag-r2-p1-4-A",
        },
      ],
      {
        onClaimRun: async (body, execute) => {
          observedClaimIds.push(body.claim_id);
          const result = await execute();
          if (result.claimed && !droppedAck) {
            droppedAck = true;
            throw new TeamHubRuntimeStateError(
              null,
              "Lost claim ack before external suspend",
              undefined,
              true,
              true,
            );
          }
          return result;
        },
      },
    );
    cleanups.push(h.cleanup);

    await h.application.startRuntimeState();
    await h.application.agentManager.restore();

    for (let elapsed = 30_000; elapsed <= 750_000; elapsed += 30_000) {
      await vi.advanceTimersByTimeAsync(30_000);
      await h.sendHeartbeat();
      await flushIO(4);
      if (droppedAck) break;
    }
    await waitUntil(() => droppedAck, "exhaustion claim ack dropped");
    expect(h.runs.get("run-ag-r2-p1-4-A")?.status).toBe("running");

    // External suspendContext runs BEFORE the reconcile timer fires!
    await h.application.agentManager.suspendContext(agRef);
    expect(await h.application.agentManager.getContextStatus(agRef)).toBe(
      "suspended",
    );

    // Reconcile timer fires at T+1s -> MUST still reconcile A with the original claim_id!
    await vi.advanceTimersByTimeAsync(1_000);
    await waitUntil(
      () => h.runs.get("run-ag-r2-p1-4-A")?.status === "failed",
      "Run A reconciled despite external suspendContext",
    );
    await flushIO(4);

    expect(observedClaimIds.length).toBeGreaterThanOrEqual(2);
    expect(observedClaimIds[1]).toBe(observedClaimIds[0]);

    // After recovery, Run B executes cleanly without being blocked by Run A.
    await h.sendDiagnostics(
      makeDiagnostics({ codexReady: true, antigravityStatus: "ready" }),
    );
    h.enqueueRun(
      agKey,
      "run-ag-r2-p1-4-B",
      "msg-run-ag-r2-p1-4-B",
      "Run B after suspend reconcile [msg-run-ag-r2-p1-4-B]",
    );
    h.application.runWakes!.wake(agKey, "queued");
    await waitUntil(
      () =>
        h.finishedRuns.some((entry) =>
          entry.inputIds.includes("msg-run-ag-r2-p1-4-B"),
        ),
      "Run B completes cleanly after external suspend reconcile",
    );
    await flushIO(4);

    expect(
      h.operationStarts.filter((op) =>
        op.deliveredText.includes(
          "Run B after suspend reconcile [msg-run-ag-r2-p1-4-B]",
        ),
      ),
    ).toHaveLength(1);
    expect(h.runStatusCounts()).toEqual({
      queued: 0,
      running: 0,
      succeeded: 1,
      failed: 1,
      canceled: 0,
    });
  });

  it("Round 2 P1-5: inline authentication_required sweep tracks lost-ack claim on converted orphaned steer and recovers it on re-auth without stranding running", async () => {
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "Date", "performance"],
    });
    const observedClaimIds: string[] = [];
    let dropClaimAck = true;
    let droppedClaims = 0;

    const agRef = refOf("agent-ag-r2-p1-5", "room-ag-r2-p1-5");
    const agKey = encodeExecutionContextRef(agRef);
    const h = await createIsolatedHarness(
      [
        {
          agentId: "agent-ag-r2-p1-5",
          roomId: "room-ag-r2-p1-5",
          runtimeType: "antigravity",
          model: ANTIGRAVITY_MODEL,
          initialResidency: "active",
        },
      ],
      {
        initialAntigravityStatus: "authentication_required",
        onClaimRun: async (body, execute) => {
          observedClaimIds.push(body.claim_id);
          const result = await execute();
          if (result.claimed && dropClaimAck) {
            droppedClaims += 1;
            throw new TeamHubRuntimeStateError(
              null,
              "Lost claim ack during inline auth sweep",
              undefined,
              true,
              true,
            );
          }
          return result;
        },
      },
    );
    cleanups.push(h.cleanup);

    await h.application.startRuntimeState();
    await h.application.agentManager.restore().catch(() => undefined);
    h.addCurrentEpochSteer(
      agKey,
      "steer-r2-p1-5",
      "msg-steer-r2-p1-5",
      "Orphaned steer lost ack [msg-steer-r2-p1-5]",
    );
    h.application.runWakes!.wake(agKey, "steered");
    await flushIO(6);
    await waitUntil(
      () => droppedClaims >= 1,
      "inline auth sweep enqueued steer and dropped claim ack",
    );
    await flushIO(4);
    expect(h.runStatusCounts().running).toBe(1);

    // Reconcile retry at T+1s also drops ack (still auth_required),
    // proving claim_id is preserved across inline reconcile retries.
    const dropsBeforeTimer = droppedClaims;
    await vi.advanceTimersByTimeAsync(1_000);
    await waitUntil(
      () => droppedClaims > dropsBeforeTimer,
      "inline reconcile attempt reused same claim_id",
    );
    expect(observedClaimIds.every((id) => id === observedClaimIds[0])).toBe(
      true,
    );

    // User re-authenticates and network recovers! Reconcile immediately wakes,
    // reclaims with original claim_id, requeues the Run, and executes it exact-once!
    dropClaimAck = false;
    await h.sendDiagnostics(
      makeDiagnostics({ codexReady: true, antigravityStatus: "ready" }),
    );
    await waitUntil(
      () =>
        h.finishedRuns.some((entry) =>
          entry.inputIds.includes("msg-steer-r2-p1-5"),
        ),
      "converted orphaned steer requeued and executed after re-auth",
    );
    await flushIO(4);

    expect(observedClaimIds.length).toBeGreaterThanOrEqual(3);
    expect(observedClaimIds[0]).toBeTruthy();
    expect(observedClaimIds[1]).toBe(observedClaimIds[0]);
    expect(observedClaimIds[2]).toBe(observedClaimIds[0]);
    expect(
      h.finishedRuns.filter((entry) =>
        entry.inputIds.includes("msg-steer-r2-p1-5"),
      ),
    ).toEqual([
      expect.objectContaining({
        inputIds: ["msg-steer-r2-p1-5"],
        terminal: expect.objectContaining({ type: "succeeded" }),
      }),
    ]);
    expect(
      h.operationStarts.filter((op) =>
        op.deliveredText.includes(
          "Orphaned steer lost ack [msg-steer-r2-p1-5]",
        ),
      ),
    ).toHaveLength(1);
    expect(h.runStatusCounts()).toEqual({
      queued: 0,
      running: 0,
      succeeded: 1,
      failed: 0,
      canceled: 0,
    });
  });

  it("Round 2 P2-6: non-retryable HTTP 403 pauses claim reconciliation immediately instead of looping for an hour, and resumes cleanly on explicit recovery", async () => {
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "Date", "performance"],
    });
    const observedClaimIds: string[] = [];
    let droppedInitialAck = false;
    let return403 = false;
    let forbiddenCalls = 0;

    const agRef = refOf("agent-ag-r2-p2-6", "room-ag-r2-p2-6");
    const h = await createIsolatedHarness(
      [
        {
          agentId: "agent-ag-r2-p2-6",
          roomId: "room-ag-r2-p2-6",
          runtimeType: "antigravity",
          model: ANTIGRAVITY_MODEL,
          initialResidency: "active",
          queuedRunId: "run-ag-r2-p2-6",
        },
      ],
      {
        onClaimRun: async (body, execute) => {
          observedClaimIds.push(body.claim_id);
          if (return403) {
            forbiddenCalls += 1;
            throw new TeamHubRuntimeStateError(
              403,
              "Forbidden",
              "FORBIDDEN",
              false,
              false,
            );
          }
          const result = await execute();
          if (result.claimed && !droppedInitialAck) {
            droppedInitialAck = true;
            return403 = true;
            throw new TeamHubRuntimeStateError(
              null,
              "Lost claim ack before 403",
              undefined,
              true,
              true,
            );
          }
          return result;
        },
      },
    );
    cleanups.push(h.cleanup);

    await h.application.startRuntimeState();
    await h.application.agentManager.restore();

    for (let elapsed = 30_000; elapsed <= 750_000; elapsed += 30_000) {
      await vi.advanceTimersByTimeAsync(30_000);
      await h.sendHeartbeat();
      await flushIO(4);
      if (droppedInitialAck) break;
    }
    await waitUntil(() => droppedInitialAck, "initial claim ack dropped");

    // Reconcile attempt at T+1s hits non-retryable 403 and MUST pause immediately!
    await vi.advanceTimersByTimeAsync(1_000);
    await waitUntil(() => forbiddenCalls === 1, "first reconcile hit 403");
    await flushIO(4);

    // Advance an entire hour (3600s) -> ZERO additional blind retries!
    for (let i = 0; i < 12; i += 1) {
      await vi.advanceTimersByTimeAsync(300_000);
      await h.sendHeartbeat();
      await flushIO(2);
    }
    expect(forbiddenCalls).toBe(1);
    expect(
      h.logs.filter(
        (entry) =>
          entry.event === "activation.claim_reconcile_paused" &&
          entry.fields.reason === "fatal_error",
      ),
    ).toHaveLength(1);

    // Clear 403 and fire explicit runtime recovery -> retained claim_id resumes and succeeds!
    return403 = false;
    await h.sendDiagnostics(
      makeDiagnostics({ codexReady: true, antigravityStatus: "ready" }),
    );
    await waitUntil(
      () => h.finishedRuns.some((entry) => entry.runId === "run-ag-r2-p2-6"),
      "paused reconcile resumed on explicit recovery and completed run",
    );
    await flushIO(4);

    expect(observedClaimIds[1]).toBe(observedClaimIds[0]);
    expect(observedClaimIds[2]).toBe(observedClaimIds[0]);
    expect(h.runStatusCounts()).toEqual({
      queued: 0,
      running: 0,
      succeeded: 1,
      failed: 0,
      canceled: 0,
    });
    expect(await h.application.agentManager.getContextStatus(agRef)).toBe(
      "active",
    );
  });

  it("Round 2 P2-7: repeated pi ready transitions at T=0 do not wake Antigravity transient_mcp retries or bypass its 6-retry cap", async () => {
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "Date", "performance"],
    });
    let mcpFailures = 0;

    const agRef = refOf("agent-ag-r2-p2-7", "room-ag-r2-p2-7");
    const agKey = encodeExecutionContextRef(agRef);
    const h = await createIsolatedHarness(
      [
        {
          agentId: "agent-ag-r2-p2-7",
          roomId: "room-ag-r2-p2-7",
          runtimeType: "antigravity",
          model: ANTIGRAVITY_MODEL,
          initialResidency: "active",
          queuedRunId: "run-ag-r2-p2-7",
        },
      ],
      {
        initialAntigravityStatus: "ready",
        mcpContextResolver: {
          resolve: async () => {
            mcpFailures += 1;
            throw new TeamHubMcpContextResolverError("resolver_unavailable");
          },
        },
      },
    );
    cleanups.push(h.cleanup);

    await h.application.startRuntimeState();
    await h.application.agentManager.restore();
    await waitUntil(() => mcpFailures === 1, "initial MCP failure recorded");

    // Repeatedly flap pi (error -> ready) 12 times at virtual time T=0!
    for (let i = 0; i < 12; i += 1) {
      await h.sendDiagnostics(
        makeDiagnostics({
          codexReady: true,
          antigravityStatus: "ready",
          piReady: false,
        }),
      );
      await h.sendDiagnostics(
        makeDiagnostics({
          codexReady: true,
          antigravityStatus: "ready",
          piReady: true,
        }),
      );
      await flushIO(4);
    }
    // Zero extra retries triggered at T=0 by unrelated pi ready events!
    expect(mcpFailures).toBe(1);

    // Advance through the full MCP backoff (1+2+4+8+16+32 = 63s, stopping before
    // a later fallback scan starts a new cycle) -> strictly capped at initial
    // attempt + 6 retries = 7 total attempts, then suspended!
    await vi.advanceTimersByTimeAsync(65_000);
    await h.sendHeartbeat();
    await flushIO(6);

    expect(mcpFailures).toBe(7);
    expect(h.storedContexts.get(agKey)?.target_residency).toBe("suspended");
    expect(
      h.logs.filter(
        (entry) =>
          entry.event === "activation.restore_suspended" &&
          entry.fields.reason === "retry_exhausted",
      ),
    ).toHaveLength(1);
  });

  it("Round 2 P2-8: input arriving during the async suspend-rollback window does not produce active -> suspended -> active jitter", async () => {
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "Date", "performance"],
    });
    const mcpGate = deferredSignal();
    const mcpStarted = deferredSignal();
    const suspendWriteGate = deferredSignal();
    const suspendWriteIntercepted = deferredSignal();
    let mcpCalls = 0;
    let interceptedSuspend = false;

    const codexRef = refOf("agent-codex-r2-p2-8", "room-codex-r2-p2-8");
    const codexKey = encodeExecutionContextRef(codexRef);
    const h = await createIsolatedHarness(
      [
        {
          agentId: "agent-codex-r2-p2-8",
          roomId: "room-codex-r2-p2-8",
          runtimeType: "codex",
          model: "codex-default",
          initialResidency: "suspended",
        },
      ],
      {
        mcpContextResolver: {
          resolve: async () => {
            mcpCalls += 1;
            if (mcpCalls === 1) {
              mcpStarted.resolve();
              await mcpGate.promise;
              throw new TeamHubMcpContextResolverError("resolver_unavailable");
            }
            return {};
          },
        },
        onSetContextResidency: async (body, execute) => {
          if (
            body.context_key === codexKey &&
            body.target_residency === "suspended" &&
            !interceptedSuspend
          ) {
            interceptedSuspend = true;
            suspendWriteIntercepted.resolve();
            await suspendWriteGate.promise;
          }
          return execute();
        },
      },
    );
    cleanups.push(h.cleanup);

    await h.application.startRuntimeState();
    await h.application.agentManager.restore();

    // Presence preparation activates (suspended -> active, rev 1 -> 2), then fails.
    h.application.prepareRuntimeContextForPresence(codexKey);
    await mcpStarted.promise;
    mcpGate.resolve();

    // Pause right as preparation rollback sends `setContextResidency(suspended)`
    // with pinned `expected_revision` = preparation revision!
    await suspendWriteIntercepted.promise;

    // Concurrent new input commits in TeamHub (advancing state_revision 2 -> 3)
    // and wakes the Context BEFORE the rollback write reaches TeamHub!
    h.enqueueRun(
      codexKey,
      "run-codex-r2-p2-8",
      "msg-run-codex-r2-p2-8",
      "Concurrent input during rollback [msg-run-codex-r2-p2-8]",
      { inputMode: "trusted_turn" },
    );
    h.application.runWakes!.wake(codexKey, "queued");
    suspendWriteGate.resolve();

    await waitUntil(
      () =>
        h.finishedRuns.some((entry) =>
          entry.inputIds.includes("msg-run-codex-r2-p2-8"),
        ),
      "concurrent input completes without active -> suspended -> active jitter",
    );
    await flushIO(4);

    // TeamHub CAS rejected the stale rollback revision (never persisted suspended!),
    // so Context stayed active and delivered the input exact-once.
    expect(h.storedContexts.get(codexKey)?.target_residency).toBe("active");
    expect(
      h.operationStarts.filter((op) =>
        op.deliveredText.includes(
          "Concurrent input during rollback [msg-run-codex-r2-p2-8]",
        ),
      ),
    ).toHaveLength(1);
    expect(h.runStatusCounts()).toEqual({
      queued: 0,
      running: 0,
      succeeded: 1,
      failed: 0,
      canceled: 0,
    });
  });

  it("Round 2 P2-9: reclaims input revision tracking maps once Contexts are stopped or removed", async () => {
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "Date", "performance"],
    });
    const ref1 = refOf("agent-codex-r2-p2-9a", "room-codex-r2-p2-9a");
    const ref2 = refOf("agent-codex-r2-p2-9b", "room-codex-r2-p2-9b");
    const key1 = encodeExecutionContextRef(ref1);
    const key2 = encodeExecutionContextRef(ref2);
    const h = await createIsolatedHarness([
      {
        agentId: "agent-codex-r2-p2-9a",
        roomId: "room-codex-r2-p2-9a",
        runtimeType: "codex",
        model: "codex-default",
        initialResidency: "active",
        queuedRunId: "run-p2-9a",
      },
      {
        agentId: "agent-codex-r2-p2-9b",
        roomId: "room-codex-r2-p2-9b",
        runtimeType: "codex",
        model: "codex-default",
        initialResidency: "active",
        queuedRunId: "run-p2-9b",
      },
    ]);
    cleanups.push(h.cleanup);

    await h.application.startRuntimeState();
    await h.application.agentManager.restore();
    await waitUntil(
      () =>
        h.finishedRuns.some((entry) => entry.runId === "run-p2-9a") &&
        h.finishedRuns.some((entry) => entry.runId === "run-p2-9b"),
      "initial runs complete before context teardown",
    );

    h.application.runWakes!.wake(key1, "queued");
    h.application.runWakes!.wake(key2, "steered");
    await flushIO(4);
    expect(h.application.agentManager).toBeInstanceOf(ExecutorRegistry);
    if (!(h.application.agentManager instanceof ExecutorRegistry)) {
      throw new Error("Expected ExecutorRegistry instance");
    }
    expect(
      h.application.agentManager.retainedInputRevisionTrackingSize()
        .wakeRevisions,
    ).toBeGreaterThanOrEqual(2);

    await h.application.agentManager.stopContext(ref1);
    await h.application.agentManager.stopContext(ref2);
    await flushIO(4);

    expect(
      h.application.agentManager.retainedInputRevisionTrackingSize(),
    ).toEqual({
      wakeRevisions: 0,
      freshInputRevisions: 0,
    });
  });

  it("Round 3 P1-1: never deadlocks on runContext(key) when a reconcile timer or input wake queues behind an in-flight activation or resumeContext", async () => {
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "Date", "performance"],
    });
    const agRef = refOf("agent-ag-r3-p1-1a", "room-ag-r3-p1-1a");
    const agKey = encodeExecutionContextRef(agRef);
    let claimCalls = 0;
    const mcpStarted = deferredSignal();
    const mcpGate = deferredSignal();
    let blockMcpForB = false;

    // Round 4 P2-5: keep registration in "updating" (409) until AFTER B enters
    // MCP and the background reconcile actually queues behind B on runContext,
    // then assert the pending reconcile token + original claim_id are live right
    // at takeover time.
    let originalClaimId: string | undefined;
    const h = await createIsolatedHarness(
      [
        {
          agentId: "agent-ag-r3-p1-1a",
          roomId: "room-ag-r3-p1-1a",
          runtimeType: "antigravity",
          model: ANTIGRAVITY_MODEL,
          initialResidency: "active",
          queuedRunId: "run-ag-r3-p1-1-a",
        },
      ],
      {
        initialAntigravityStatus: "error",
        mcpContextResolver: {
          resolve: async () => {
            if (blockMcpForB) {
              blockMcpForB = false;
              mcpStarted.resolve();
              await mcpGate.promise;
            }
            return {};
          },
        },
        onClaimRun: async (body, execute) => {
          if (body.context_key === agKey) {
            claimCalls += 1;
            if (claimCalls === 1) {
              originalClaimId = body.claim_id;
              // Commit Run A in TeamHub, then lose HTTP response ack and mark
              // registration updating so reconcile retry #1 hits HTTP 409.
              await execute();
              h.registrationStatuses.set("agent-ag-r3-p1-1a", "updating");
              throw new TeamHubRuntimeStateError(
                null,
                "connection reset after claim commit",
                undefined,
                true,
              );
            }
          }
          return execute();
        },
      },
    );
    cleanups.push(h.cleanup);

    await h.application.startRuntimeState();
    await h.application.agentManager.restore();

    // Exhaust retries (30+60+120+240+300 = 750s) so Run A is claimed with lost
    // ack; registration updating causes reconcile retry #1 to get HTTP 409 and
    // schedule a backoff timer.
    for (let elapsed = 0; elapsed < 760_000; elapsed += 30_000) {
      await vi.advanceTimersByTimeAsync(30_000);
      await h.sendHeartbeat();
    }
    await waitUntil(
      () =>
        h.runs.get("run-ag-r3-p1-1-a")?.status === "running" && claimCalls >= 2,
      "Run A committed running and hit 409 on reconcile retry #1",
    );

    if (!(h.application.agentManager instanceof ExecutorRegistry)) {
      throw new Error("Expected ExecutorRegistry instance");
    }
    const registry = h.application.agentManager;

    // Runtime recovers while registration stays "updating" (so reconcile cannot
    // clear before takeover); start B's activation and pause inside runContext
    // awaiting MCP.
    blockMcpForB = true;
    h.enqueueRun(
      agKey,
      "run-ag-r3-p1-1-b",
      "msg-run-ag-r3-p1-1-b",
      "Queued B while holding runContext [msg-run-ag-r3-p1-1-b]",
    );
    h.application.runWakes!.wake(agKey, "queued");
    await h.sendDiagnostics(
      makeDiagnostics({ codexReady: true, antigravityStatus: "ready" }),
    );
    await mcpStarted.promise;

    // While B holds runContext(key) awaiting MCP, advance past the reconcile
    // timer so the background reconcile queues behind B on runContext(key),
    // proving pending reconcile + queued scheduledToken + original claim_id are
    // genuinely live at the takeover boundary!
    await vi.advanceTimersByTimeAsync(10_000);
    await flushIO(4);
    const pendingAtTakeover = registry.inspectPendingClaimReconcile(agRef);
    expect(pendingAtTakeover).not.toBeNull();
    expect(pendingAtTakeover?.claimId).toBe(originalClaimId);
    expect(pendingAtTakeover?.scheduledToken).not.toBeNull();

    // Restore registration active and release MCP: B must invalidate the queued
    // reconcile, take over original claim_id inline without self-deadlocking,
    // requeue A, and execute both A and B.
    h.registrationStatuses.set("agent-ag-r3-p1-1a", "active");
    mcpGate.resolve();
    await waitUntil(
      () =>
        h.finishedRuns.some((r) => r.runId === "run-ag-r3-p1-1-a") &&
        h.finishedRuns.some((r) => r.runId === "run-ag-r3-p1-1-b"),
      "both Run A and Run B complete with zero deadlock",
    );

    expect(h.runStatusCounts()).toEqual({
      queued: 0,
      running: 0,
      succeeded: 2,
      failed: 0,
      canceled: 0,
    });
    expect(
      h.operationStarts.filter((op) => op.runId === "run-ag-r3-p1-1-a"),
    ).toHaveLength(1);
    expect(
      h.operationStarts.filter((op) => op.runId === "run-ag-r3-p1-1-b"),
    ).toHaveLength(1);
  });

  it("Round 3 P1-1 (resume variant): resumeContext holding runContext(key) while new input wakes reconcile completes cleanly without hanging", async () => {
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "Date", "performance"],
    });
    const agRef = refOf("agent-ag-r3-p1-1b", "room-ag-r3-p1-1b");
    const agKey = encodeExecutionContextRef(agRef);
    let claimCalls = 0;
    let originalClaimId: string | undefined;
    let rejectWith403 = true;
    const mcpStarted = deferredSignal();
    const mcpGate = deferredSignal();
    let blockMcpForResume = false;

    const h = await createIsolatedHarness(
      [
        {
          agentId: "agent-ag-r3-p1-1b",
          roomId: "room-ag-r3-p1-1b",
          runtimeType: "antigravity",
          model: ANTIGRAVITY_MODEL,
          initialResidency: "active",
          queuedRunId: "run-ag-r3-p1-1b-a",
        },
      ],
      {
        initialAntigravityStatus: "error",
        mcpContextResolver: {
          resolve: async () => {
            if (blockMcpForResume) {
              blockMcpForResume = false;
              mcpStarted.resolve();
              await mcpGate.promise;
            }
            return {};
          },
        },
        onClaimRun: async (body, execute) => {
          if (body.context_key === agKey) {
            claimCalls += 1;
            if (claimCalls === 1) {
              originalClaimId = body.claim_id;
              await execute();
              throw new TeamHubRuntimeStateError(
                null,
                "lost claim ack",
                undefined,
                true,
              );
            }
            if (rejectWith403) {
              throw new TeamHubRuntimeStateError(
                403,
                "temporary forbidden pause",
                "FORBIDDEN",
                false,
              );
            }
          }
          return execute();
        },
      },
    );
    cleanups.push(h.cleanup);

    await h.application.startRuntimeState();
    await h.application.agentManager.restore();

    for (let elapsed = 0; elapsed < 760_000; elapsed += 30_000) {
      await vi.advanceTimersByTimeAsync(30_000);
      await h.sendHeartbeat();
    }
    await waitUntil(
      () =>
        h.logs.some(
          (entry) =>
            entry.event === "activation.claim_reconcile_paused" &&
            entry.fields.reason === "fatal_error",
        ),
      "reconcile paused on 403 before resumeContext",
    );

    if (!(h.application.agentManager instanceof ExecutorRegistry)) {
      throw new Error("Expected ExecutorRegistry instance");
    }
    const registry = h.application.agentManager;

    // Recover Antigravity while 403 stays active so the ready-triggered
    // reconcile re-pauses instead of clearing before resumeContext; then call
    // resumeContext which acquires runContext(key) and blocks in MCP.
    await h.sendDiagnostics(
      makeDiagnostics({ codexReady: true, antigravityStatus: "ready" }),
    );
    await waitUntil(
      () =>
        h.logs.filter(
          (entry) =>
            entry.event === "activation.claim_reconcile_paused" &&
            entry.fields.reason === "fatal_error",
        ).length >= 2,
      "ready-triggered reconcile also paused on 403 so claim remains pending",
    );

    blockMcpForResume = true;
    const resumePromise = h.application.agentManager.resumeContext(agRef);
    await mcpStarted.promise;

    // While resumeContext holds runContext(key) awaiting MCP, enqueue B and
    // deliver a queued wake (which triggers noteInputArrived -> queues
    // background reconcile behind resumeContext on runContext(key)).
    h.enqueueRun(
      agKey,
      "run-ag-r3-p1-1b-b",
      "msg-run-ag-r3-p1-1b-b",
      "New input during resumeContext [msg-run-ag-r3-p1-1b-b]",
    );
    h.application.runWakes!.wake(agKey, "queued");
    await flushIO(4);

    // Round 4 P2-5: assert pending reconcile + queued scheduledToken + original
    // claim_id are live right when resumeContext proceeds into takeover!
    const pendingAtTakeover = registry.inspectPendingClaimReconcile(agRef);
    expect(pendingAtTakeover).not.toBeNull();
    expect(pendingAtTakeover?.claimId).toBe(originalClaimId);
    expect(pendingAtTakeover?.scheduledToken).not.toBeNull();

    rejectWith403 = false;
    mcpGate.resolve();
    await resumePromise;
    await waitUntil(
      () =>
        h.finishedRuns.some((r) => r.runId === "run-ag-r3-p1-1b-a") &&
        h.finishedRuns.some((r) => r.runId === "run-ag-r3-p1-1b-b"),
      "resumeContext + new input complete both A and B with zero hang",
    );

    expect(h.runStatusCounts()).toEqual({
      queued: 0,
      running: 0,
      succeeded: 2,
      failed: 0,
      canceled: 0,
    });
  });

  it("Round 3 P1-2: re-dispatches reconcile automatically when the sole ready event arrives while an in-flight request fails with 403", async () => {
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "Date", "performance"],
    });
    const agRef = refOf("agent-ag-r3-p1-2", "room-ag-r3-p1-2");
    const agKey = encodeExecutionContextRef(agRef);
    let claimCalls = 0;
    const secondReconcileStarted = deferredSignal();
    const secondReconcileGate = deferredSignal();

    const h = await createIsolatedHarness(
      [
        {
          agentId: "agent-ag-r3-p1-2",
          roomId: "room-ag-r3-p1-2",
          runtimeType: "antigravity",
          model: ANTIGRAVITY_MODEL,
          initialResidency: "active",
          queuedRunId: "run-ag-r3-p1-2-a",
        },
      ],
      {
        initialAntigravityStatus: "error",
        onClaimRun: async (body, execute) => {
          if (body.context_key === agKey) {
            claimCalls += 1;
            if (claimCalls === 1) {
              await execute();
              throw new TeamHubRuntimeStateError(
                null,
                "ack lost after commit",
                undefined,
                true,
              );
            }
            if (claimCalls === 2) {
              secondReconcileStarted.resolve();
              await secondReconcileGate.promise;
              throw new TeamHubRuntimeStateError(
                403,
                "stale auth forbidden during recovery",
                "FORBIDDEN",
                false,
              );
            }
          }
          return execute();
        },
      },
    );
    cleanups.push(h.cleanup);

    await h.application.startRuntimeState();
    await h.application.agentManager.restore();

    for (let elapsed = 0; elapsed < 760_000; elapsed += 30_000) {
      await vi.advanceTimersByTimeAsync(30_000);
      await h.sendHeartbeat();
    }
    await secondReconcileStarted.promise;

    // While reconcile request #2 is in flight, the ONLY ready event arrives.
    await h.sendDiagnostics(
      makeDiagnostics({ codexReady: true, antigravityStatus: "ready" }),
    );
    await flushIO(4);

    // Now the stale in-flight request #2 rejects with 403. Reconcile must NOT
    // pause permanently; outer finally must detect the newer wakeGeneration,
    // auto-dispatch request #3 with the original claim_id, and execute Run A
    // with zero manual resume.
    secondReconcileGate.resolve();
    await waitUntil(
      () => h.finishedRuns.some((r) => r.runId === "run-ag-r3-p1-2-a"),
      "Run A auto-recovers and finishes without manual resume",
    );

    expect(claimCalls).toBeGreaterThanOrEqual(3);
    expect(h.runStatusCounts()).toEqual({
      queued: 0,
      running: 0,
      succeeded: 1,
      failed: 0,
      canceled: 0,
    });
    expect(
      h.operationStarts.filter((op) => op.runId === "run-ag-r3-p1-2-a"),
    ).toHaveLength(1);
    expect(
      h.logs.filter(
        (entry) => entry.event === "activation.claim_reconcile_paused",
      ),
    ).toHaveLength(0);
  });

  it("Round 3 P1-3: exhaustion uses attempt-start revision so queued or steered B arriving during final getContext is never killed", async () => {
    for (const arrivalKind of ["queued", "steered"] as const) {
      vi.useFakeTimers({
        toFake: ["setTimeout", "clearTimeout", "Date", "performance"],
      });
      const suffix = `r3-p1-3-${arrivalKind}`;
      const agRef = refOf(`agent-ag-${suffix}`, `room-ag-${suffix}`);
      const agKey = encodeExecutionContextRef(agRef);
      const finalGetContextStarted = deferredSignal();
      const finalGetContextGate = deferredSignal();
      const startedAtMs = Date.now();
      let getContextCount = 0;
      let interceptedFinalGet = false;

      const h = await createIsolatedHarness(
        [
          {
            agentId: `agent-ag-${suffix}`,
            roomId: `room-ag-${suffix}`,
            runtimeType: "antigravity",
            model: ANTIGRAVITY_MODEL,
            initialResidency: "active",
            queuedRunId: `run-a-${suffix}`,
          },
        ],
        {
          initialAntigravityStatus: "error",
          onGetContext: async (contextKey, execute) => {
            if (contextKey === agKey) {
              getContextCount += 1;
              // Initial bind/restore + 4 prior retries (30,90,210,450s) precede
              // the final T=750s retry's getContext read.
              if (Date.now() - startedAtMs >= 750_000 && !interceptedFinalGet) {
                interceptedFinalGet = true;
                finalGetContextStarted.resolve();
                await finalGetContextGate.promise;
              }
            }
            return execute();
          },
        },
      );
      cleanups.push(async () => {
        finalGetContextGate.resolve();
        await h.cleanup();
      });

      await h.application.startRuntimeState();
      await h.application.agentManager.restore();

      // Advance to the T=750s final retry so it pauses inside getContext.
      for (let elapsed = 0; elapsed < 750_000; elapsed += 30_000) {
        await vi.advanceTimersByTimeAsync(30_000);
        await h.sendHeartbeat();
      }
      await finalGetContextStarted.promise;
      expect(getContextCount).toBeGreaterThanOrEqual(5);

      // T+510ms while final getContext is blocked: submit B with normal event.
      await vi.advanceTimersByTimeAsync(510);
      if (arrivalKind === "queued") {
        h.enqueueRun(
          agKey,
          `run-b-${suffix}`,
          `msg-b-${suffix}`,
          `Fresh queued B during getContext [msg-b-${suffix}]`,
        );
        h.application.runWakes!.wake(agKey, "queued");
      } else {
        h.addCurrentEpochSteer(
          agKey,
          `steer-b-${suffix}`,
          `msg-b-${suffix}`,
          `Fresh steered B during getContext [msg-b-${suffix}]`,
        );
        h.application.runWakes!.wake(agKey, "steered");
      }
      await flushIO(4);

      // Unblock final getContext (Antigravity is still unavailable!).
      finalGetContextGate.resolve();
      await flushIO(8);

      // Exhaustion must abort using attemptStartRevision and kill NEITHER A nor B.
      expect(h.runStatusCounts().failed).toBe(0);
      expect(
        h.logs.some(
          (entry) =>
            entry.event === "activation.restore_exhaustion_aborted" &&
            entry.fields.newInputArrived === true,
        ),
      ).toBe(true);

      // Now Antigravity becomes ready -> BOTH A and B must execute exact-once!
      await h.sendDiagnostics(
        makeDiagnostics({ codexReady: true, antigravityStatus: "ready" }),
      );
      await waitUntil(
        () =>
          h.finishedRuns.some((r) =>
            r.inputIds.includes(`msg-run-a-${suffix}`),
          ) &&
          h.finishedRuns.some((r) => r.inputIds.includes(`msg-b-${suffix}`)),
        `${arrivalKind}: both A and B succeed after recovery`,
      );

      expect(h.runStatusCounts()).toEqual({
        queued: 0,
        running: 0,
        succeeded: 2,
        failed: 0,
        canceled: 0,
      });
      expect(
        h.operationStarts.filter((op) =>
          op.deliveredText.includes(`msg-b-${suffix}`),
        ),
      ).toHaveLength(1);

      await h.cleanup();
      cleanups.pop();
      vi.useRealTimers();
    }
  });

  it("Round 3 P1-4: abandons uncertain sweep when initial getWorkState fails at T=750s instead of widening snapshot to kill later steer S", async () => {
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "Date", "performance"],
    });
    const agRef = refOf("agent-ag-r3-p1-4", "room-ag-r3-p1-4");
    const agKey = encodeExecutionContextRef(agRef);
    const startedAtMs = Date.now();
    let injectedWorkStateFailure = false;

    const h = await createIsolatedHarness(
      [
        {
          agentId: "agent-ag-r3-p1-4",
          roomId: "room-ag-r3-p1-4",
          runtimeType: "antigravity",
          model: ANTIGRAVITY_MODEL,
          initialResidency: "active",
          queuedRunId: "run-ag-r3-p1-4-a",
        },
      ],
      {
        initialAntigravityStatus: "error",
        onGetWorkState: async (contextKey, execute) => {
          if (
            contextKey === agKey &&
            Date.now() - startedAtMs >= 750_000 &&
            !injectedWorkStateFailure
          ) {
            injectedWorkStateFailure = true;
            throw new TeamHubRuntimeStateError(
              503,
              "work state read temporarily unavailable",
              "UNAVAILABLE",
              true,
            );
          }
          return execute();
        },
      },
    );
    cleanups.push(h.cleanup);

    await h.application.startRuntimeState();
    await h.application.agentManager.restore();

    // Advance through T=750s exhaustion so initial getWorkState fails with 503.
    for (let elapsed = 0; elapsed < 750_000; elapsed += 30_000) {
      await vi.advanceTimersByTimeAsync(30_000);
      await h.sendHeartbeat();
    }
    await waitUntil(
      () =>
        injectedWorkStateFailure &&
        h.logs.some(
          (entry) =>
            entry.event ===
            "activation.restore_exhaustion_snapshot_unavailable",
        ),
      "initial T=750s getWorkState 503 abandons uncertain exhaustion sweep",
    );

    // T+510ms: new steer S commits in TeamHub with delayed real-time wake hint.
    await vi.advanceTimersByTimeAsync(510);
    h.addCurrentEpochSteer(
      agKey,
      "steer-s-r3-p1-4",
      "msg-steer-s-r3-p1-4",
      "Late steer S after failed initial snapshot [msg-steer-s-r3-p1-4]",
    );

    // Advance 2s past the old 1s reconcile retry window: NO widened steer scan
    // may touch or kill S!
    await vi.advanceTimersByTimeAsync(2_000);
    await flushIO(6);
    expect(h.steers.get("steer-s-r3-p1-4")?.settled).toBe(false);
    expect(h.runStatusCounts().failed).toBe(0);

    // Now Antigravity becomes ready -> BOTH A and S execute exact-once!
    await h.sendDiagnostics(
      makeDiagnostics({ codexReady: true, antigravityStatus: "ready" }),
    );
    await waitUntil(
      () =>
        h.finishedRuns.some((r) => r.runId === "run-ag-r3-p1-4-a") &&
        h.finishedRuns.some((r) => r.inputIds.includes("msg-steer-s-r3-p1-4")),
      "both A and late steer S succeed after recovery",
    );

    expect(h.runStatusCounts()).toEqual({
      queued: 0,
      running: 0,
      succeeded: 2,
      failed: 0,
      canceled: 0,
    });
    expect(
      h.operationStarts.filter((op) =>
        op.deliveredText.includes("msg-steer-s-r3-p1-4"),
      ),
    ).toHaveLength(1);
  });

  it("Round 3 P1-5: bounds persistent finishRun 503 within 12-attempt reconcile cap, keeps same-key queue unblocked, and cancels detached finish immediately on close()", async () => {
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "Date", "performance"],
    });
    const agRef = refOf("agent-ag-r3-p1-5", "room-ag-r3-p1-5");
    const agKey = encodeExecutionContextRef(agRef);
    let failedFinishCalls = 0;

    const h = await createIsolatedHarness(
      [
        {
          agentId: "agent-ag-r3-p1-5",
          roomId: "room-ag-r3-p1-5",
          runtimeType: "antigravity",
          model: ANTIGRAVITY_MODEL,
          initialResidency: "active",
          queuedRunId: "run-ag-r3-p1-5-a",
        },
      ],
      {
        initialAntigravityStatus: "error",
        onFinishRun: async (body, execute) => {
          if (body.context_key === agKey && body.terminal.type === "failed") {
            failedFinishCalls += 1;
            throw new TeamHubRuntimeStateError(
              503,
              "persistent finishRun 503",
              "UNAVAILABLE",
              true,
            );
          }
          return execute();
        },
      },
    );
    cleanups.push(h.cleanup);

    await h.application.startRuntimeState();
    await h.application.agentManager.restore();

    // Exhaust retries at T=750s, then advance 30 full minutes under persistent
    // finishRun 503: reconcile must pause cleanly at budget cap (1 initial + 12
    // reconcile retries = 13 max writes, never 362 writes!).
    for (let elapsed = 0; elapsed < 2_600_000; elapsed += 30_000) {
      await vi.advanceTimersByTimeAsync(30_000);
      await h.sendHeartbeat();
    }
    await flushIO(6);

    expect(failedFinishCalls).toBe(13);
    expect(
      h.logs.filter(
        (entry) =>
          entry.event === "activation.claim_reconcile_paused" &&
          entry.fields.reason === "budget_exhausted",
      ),
    ).toHaveLength(1);

    // Same-key queue is NOT deadlocked or monopolized: recover Antigravity and
    // submit B -> A is requeued and BOTH A and B succeed!
    h.enqueueRun(
      agKey,
      "run-ag-r3-p1-5-b",
      "msg-run-ag-r3-p1-5-b",
      "Input B after finishRun 503 pause [msg-run-ag-r3-p1-5-b]",
    );
    h.application.runWakes!.wake(agKey, "queued");
    await h.sendDiagnostics(
      makeDiagnostics({ codexReady: true, antigravityStatus: "ready" }),
    );
    await waitUntil(
      () =>
        h.finishedRuns.some((r) => r.runId === "run-ag-r3-p1-5-a") &&
        h.finishedRuns.some((r) => r.runId === "run-ag-r3-p1-5-b"),
      "both A and B succeed after finishRun 503 budget pause",
    );
    expect(h.runStatusCounts()).toEqual({
      queued: 0,
      running: 0,
      succeeded: 2,
      failed: 0,
      canceled: 0,
    });

    await h.cleanup();
    cleanups.pop();

    // Part B: Detached finishRun blocked in flight is cancelled IMMEDIATELY
    // when registry.close() fires AbortSignal (zero 600s hang).
    // Part B (Round 4 P2-5): trigger a REAL binding.unbound via
    // membership_epoch_id change so the live ContextExecutor is actually
    // removed and reconcile #2 enters the detached stateFactory branch;
    // registry.close() must abort detached finishRun immediately!
    const agRef2 = refOf("agent-ag-r3-p1-5b", "room-ag-r3-p1-5b");
    const agKey2 = encodeExecutionContextRef(agRef2);
    let finishAttempts2 = 0;
    let detachedSessionInitCount = 0;
    let allowDetachedInitCount = false;
    const detachedFinishBlocked = deferredSignal();
    let detachedFinishAborted = false;

    const h2 = await createIsolatedHarness(
      [
        {
          agentId: "agent-ag-r3-p1-5b",
          roomId: "room-ag-r3-p1-5b",
          runtimeType: "antigravity",
          model: ANTIGRAVITY_MODEL,
          initialResidency: "active",
          queuedRunId: "run-ag-r3-p1-5b-a",
        },
      ],
      {
        initialAntigravityStatus: "error",
        onGetSession: async (contextKey, execute) => {
          if (contextKey === agKey2 && allowDetachedInitCount) {
            detachedSessionInitCount += 1;
          }
          return execute();
        },
        onFinishRun: async (body, execute, signal) => {
          if (body.context_key === agKey2 && body.terminal.type === "failed") {
            finishAttempts2 += 1;
            if (finishAttempts2 === 1) {
              throw new TeamHubRuntimeStateError(
                503,
                "first finishRun 503",
                "UNAVAILABLE",
                true,
              );
            }
            detachedFinishBlocked.resolve();
            return new Promise((_resolve, reject) => {
              const onAbort = () => {
                detachedFinishAborted = true;
                reject(
                  new TeamHubRuntimeStateError(
                    null,
                    "aborted by registry close",
                    undefined,
                    true,
                  ),
                );
              };
              if (signal?.aborted) {
                onAbort();
                return;
              }
              signal?.addEventListener("abort", onAbort, { once: true });
            });
          }
          return execute();
        },
      },
    );
    cleanups.push(h2.cleanup);

    await h2.application.startRuntimeState();
    await h2.application.agentManager.restore();

    for (let elapsed = 0; elapsed < 750_000; elapsed += 30_000) {
      await vi.advanceTimersByTimeAsync(30_000);
      await h2.sendHeartbeat();
    }
    await waitUntil(
      () => finishAttempts2 === 1,
      "initial finishRun hit 503 with confirmed claim",
    );

    // Trigger genuine binding.unbound (membership_epoch_id rebind while
    // target_residency stays "active"): #stopUnboundContext removes the live
    // ContextExecutor, and #reconcileStoredContext skips rematerializing while
    // #pendingClaimReconciles holds the key, so reconcile #2 genuinely runs
    // detached through stateFactory!
    h2.rebindMembershipEpoch(agKey2, "membership-rebound-detached-p1-5");
    await h2.application.refreshRuntimeContext(agKey2);
    await waitUntil(
      () =>
        h2.logs.some(
          (entry) =>
            entry.event === "binding.unbound" &&
            entry.fields.contextKey === agKey2,
        ),
      "genuine binding.unbound removed the live ContextExecutor",
    );
    allowDetachedInitCount = true;
    await vi.advanceTimersByTimeAsync(1_500);
    await detachedFinishBlocked.promise;
    expect(detachedSessionInitCount).toBeGreaterThanOrEqual(1);

    // close() must abort the blocked detached finishRun immediately without
    // advancing timers or hanging 600s!
    await h2.application.agentManager.close();
    expect(detachedFinishAborted).toBe(true);
  });

  it("Round 3 P2-6: inline authentication_required whose first claim returns 403 with no steers pauses cleanly and recovers immediately on re-auth", async () => {
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "Date", "performance"],
    });
    const agRef = refOf("agent-ag-r3-p2-6", "room-ag-r3-p2-6");
    const agKey = encodeExecutionContextRef(agRef);
    let claimCalls = 0;
    let rejectClaimWith403 = true;

    const h = await createIsolatedHarness(
      [
        {
          agentId: "agent-ag-r3-p2-6",
          roomId: "room-ag-r3-p2-6",
          runtimeType: "antigravity",
          model: ANTIGRAVITY_MODEL,
          initialResidency: "suspended",
        },
      ],
      {
        initialAntigravityStatus: "authentication_required",
        onClaimRun: async (body, execute) => {
          if (body.context_key === agKey) {
            claimCalls += 1;
            if (rejectClaimWith403) {
              throw new TeamHubRuntimeStateError(
                403,
                "inline claim forbidden",
                "FORBIDDEN",
                false,
              );
            }
          }
          return execute();
        },
      },
    );
    cleanups.push(h.cleanup);

    await h.application.startRuntimeState();
    await h.application.agentManager.restore();

    h.enqueueRun(
      agKey,
      "run-ag-r3-p2-6-a",
      "msg-run-ag-r3-p2-6-a",
      "Queued input under auth failure + direct 403 [msg-run-ag-r3-p2-6-a]",
    );
    h.application.runWakes!.wake(agKey, "queued");

    await waitUntil(
      () =>
        h.logs.some(
          (entry) =>
            entry.event === "activation.claim_reconcile_paused" &&
            entry.fields.reason === "fatal_error",
        ),
      "inline auth failure direct 403 pauses cleanly without completing away batch",
    );
    const claimsAfterPause = claimCalls;
    expect(claimsAfterPause).toBe(1);

    // Advance 1 full hour of periodic RunWakeDispatcher waiting scans: scan
    // wakes must be suppressed (zero 81x/hr blind retry storm!).
    for (let elapsed = 0; elapsed < 3_600_000; elapsed += 60_000) {
      await vi.advanceTimersByTimeAsync(60_000);
      await h.sendHeartbeat();
      await h.application.runWakes!.scanNow();
      await flushIO(2);
    }
    await flushIO(6);
    expect(claimCalls).toBe(claimsAfterPause);

    // Clear 403 and re-authenticate Antigravity -> Run A must recover and
    // execute IMMEDIATELY without waiting for the next 30s waiting scan!
    rejectClaimWith403 = false;
    await h.sendDiagnostics(
      makeDiagnostics({ codexReady: true, antigravityStatus: "ready" }),
    );
    await waitUntil(
      () => h.finishedRuns.some((r) => r.runId === "run-ag-r3-p2-6-a"),
      "Run A executes immediately upon re-auth without waiting for scan",
    );
    expect(h.runStatusCounts()).toEqual({
      queued: 0,
      running: 0,
      succeeded: 1,
      failed: 0,
      canceled: 0,
    });
  });

  it("Round 3 P2-7: #prepareContext rollback uses immutable active-write receipt revision even after context.changed refreshes store cache", async () => {
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "Date", "performance"],
    });
    const mcpStarted = deferredSignal();
    const mcpGate = deferredSignal();
    let mcpCalls = 0;

    const codexRef = refOf("agent-codex-r3-p2-7", "room-codex-r3-p2-7");
    const codexKey = encodeExecutionContextRef(codexRef);
    const h = await createIsolatedHarness(
      [
        {
          agentId: "agent-codex-r3-p2-7",
          roomId: "room-codex-r3-p2-7",
          runtimeType: "codex",
          model: "codex-default",
          initialResidency: "suspended",
        },
      ],
      {
        mcpContextResolver: {
          resolve: async () => {
            mcpCalls += 1;
            if (mcpCalls === 1) {
              mcpStarted.resolve();
              await mcpGate.promise;
              throw new TeamHubMcpContextResolverError("resolver_unavailable");
            }
            return {};
          },
        },
      },
    );
    cleanups.push(h.cleanup);

    await h.application.startRuntimeState();
    await h.application.agentManager.restore();

    // Presence preparation persists active (rev 1 -> 2), then blocks in MCP.
    h.application.prepareRuntimeContextForPresence(codexKey);
    await mcpStarted.promise;
    expect(h.storedContexts.get(codexKey)?.state_revision).toBe("2");

    // B commits in TeamHub (rev 2 -> 3), and context.changed refreshes the
    // store's mutable cache to rev 3 BEFORE the queued wake arrives!
    h.enqueueRun(
      codexKey,
      "run-codex-r3-p2-7-b",
      "msg-run-codex-r3-p2-7-b",
      "Input B with context.changed before queued [msg-run-codex-r3-p2-7-b]",
      { inputMode: "trusted_turn" },
    );
    expect(h.storedContexts.get(codexKey)?.state_revision).toBe("3");
    await h.application.refreshRuntimeContext(codexKey);
    await flushIO(4);

    // Now MCP fails -> preparation rollback uses the unified Dekker barrier +
    // immutable active-write receipt ("2"), so it MUST NEVER send or commit a
    // `suspended` write with drifted rev "3" over B (aborts cleanly pre-write
    // or on CAS 409 for rev "2", keeping target_residency="active" at rev "3").
    mcpGate.resolve();
    await waitUntil(
      () =>
        h.logs.some(
          (entry) => entry.event === "binding.presence_preparation_abandoned",
        ),
      "preparation rollback abandoned cleanly without overwriting rev 3",
    );
    await flushIO(4);

    const suspendAttempts = h.residencyWrites.filter(
      (w) => w.contextKey === codexKey && w.targetResidency === "suspended",
    );
    for (const attempt of suspendAttempts) {
      expect(attempt.expectedRevision).toBe("2");
    }
    expect(h.storedContexts.get(codexKey)?.target_residency).toBe("active");
    expect(h.storedContexts.get(codexKey)?.state_revision).toBe("3");

    // Queued wake arrives after context.changed -> B completes exact-once!
    h.application.runWakes!.wake(codexKey, "queued");
    await waitUntil(
      () => h.finishedRuns.some((r) => r.runId === "run-codex-r3-p2-7-b"),
      "B executes cleanly after stale rollback was aborted",
    );
    expect(h.runStatusCounts()).toEqual({
      queued: 0,
      running: 0,
      succeeded: 1,
      failed: 0,
      canceled: 0,
    });
  });

  it("Round 3 P2-8: prunes both input revision tracking maps after cold startContext fails on getWorkState 403 with concurrent steer", async () => {
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "Date", "performance"],
    });
    const codexRef = refOf("agent-codex-r3-p2-8", "room-codex-r3-p2-8");
    const codexKey = encodeExecutionContextRef(codexRef);
    const workStateBlocked = deferredSignal();
    const workStateGate = deferredSignal();
    let interceptedWorkState = false;

    const h = await createIsolatedHarness(
      [
        {
          agentId: "agent-codex-r3-p2-8",
          roomId: "room-codex-r3-p2-8",
          runtimeType: "codex",
          model: "codex-default",
          initialResidency: "suspended",
        },
      ],
      {
        onGetWorkState: async (contextKey, execute) => {
          if (contextKey === codexKey && !interceptedWorkState) {
            interceptedWorkState = true;
            workStateBlocked.resolve();
            await workStateGate.promise;
            throw new TeamHubRuntimeStateError(
              403,
              "work state forbidden during cold startContext",
              "FORBIDDEN",
              false,
            );
          }
          return execute();
        },
      },
    );
    cleanups.push(h.cleanup);

    await h.application.startRuntimeState();
    await h.application.agentManager.restore();

    expect(h.application.agentManager).toBeInstanceOf(ExecutorRegistry);
    if (!(h.application.agentManager instanceof ExecutorRegistry)) {
      throw new Error("Expected ExecutorRegistry instance");
    }

    // Start cold Context; pause during context.open() -> getWorkState() while
    // #contextPromises holds the in-flight creation promise.
    const startPromise = h.application.agentManager
      .startContext(codexRef)
      .catch((error: unknown) => error);
    await workStateBlocked.promise;

    // Concurrent steer populates both wake and fresh-input revision maps while
    // #contextPromises contains codexKey.
    h.application.agentManager.noteInputArrived(codexRef, "steered");
    expect(
      h.application.agentManager.retainedInputRevisionTrackingSize(),
    ).toEqual({
      wakeRevisions: 1,
      freshInputRevisions: 1,
    });

    // Reject getWorkState with 403 -> cold creation fails and deletes
    // #contextPromises in finally, then prunes both revision maps to zero.
    workStateGate.resolve();
    const startError = await startPromise;
    expect(startError).toBeInstanceOf(TeamHubRuntimeStateError);
    await flushIO(4);

    expect(
      h.application.agentManager.retainedInputRevisionTrackingSize(),
    ).toEqual({
      wakeRevisions: 0,
      freshInputRevisions: 0,
    });
  });

  it("Round 3 P2-9: test harness enforces TeamHub SQL/Go invariants (running pending_work, non-claimable & untrusted steer guards, terminal requeue/finish 409)", async () => {
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "Date", "performance"],
    });
    const codexRef = refOf("agent-codex-r3-p2-9", "room-codex-r3-p2-9");
    const codexKey = encodeExecutionContextRef(codexRef);

    const h = await createIsolatedHarness([
      {
        agentId: "agent-codex-r3-p2-9",
        roomId: "room-codex-r3-p2-9",
        runtimeType: "codex",
        model: "codex-default",
        initialResidency: "suspended",
      },
    ]);
    cleanups.push(h.cleanup);

    // Untrusted steer before startEpoch settles as uncertain (not enqueued).
    h.addCurrentEpochSteer(
      codexKey,
      "steer-untrusted",
      "msg-steer-untrusted",
      "Untrusted steer",
      "steer",
    );
    await h.client.startEpoch();
    expect(h.steers.get("steer-untrusted")?.settled).toBe(true);
    expect(h.steers.get("steer-untrusted")?.settledOutcome).toBe("uncertain");
    expect(h.runs.size).toBe(0);

    // Non-claimable queued run IS reported in StartEpoch waiting_context_keys
    // (agent_runtime_state.sql:1712-1725) and has_pending_work=true
    // (agent_runtime_state.sql:1126-1133), while excluded from claimRun,
    // has_queued_runs, and ListWaitingContexts!
    h.enqueueRun(codexKey, "run-non-claimable", "msg-nc", "Anchored comment", {
      claimable: false,
    });
    const epochWithNonClaimable = await h.client.startEpoch();
    expect(epochWithNonClaimable.waiting_context_keys).toEqual([codexKey]);
    const workStateNonClaimable = await h.client.getWorkState(codexKey);
    expect(workStateNonClaimable.has_pending_work).toBe(true);
    expect(workStateNonClaimable.has_queued_runs).toBe(false);
    await vi.advanceTimersByTimeAsync(35_000);
    expect(h.waitingScanKeys()).toEqual([]);
    const emptyClaim = await h.client.claimRun({
      context_key: codexKey,
      epoch: h.client.epoch,
      claim_id: "claim-nc",
    });
    expect(emptyClaim.claimed).toBe(false);

    // Plain "steer" selection is excluded from message_steers
    // (agent_runtime_state.sql:1668-1674) and ListWaitingContexts, yet keeps
    // has_pending_work=true (agent_runtime_state.sql:1126-1133).
    h.addCurrentEpochSteer(
      codexKey,
      "steer-plain-live",
      "msg-steer-plain-live",
      "Plain steer",
      "steer",
    );
    const workStatePlainSteer = await h.client.getWorkState(codexKey);
    expect(workStatePlainSteer.has_pending_work).toBe(true);
    expect(workStatePlainSteer.message_steers).toBeUndefined();

    // Repeat enqueueSteer returns idempotent run_id (steer.go:35-44).
    h.addCurrentEpochSteer(
      codexKey,
      "steer-idempotent",
      "msg-steer-idempotent",
      "Idempotent steer",
      "trusted_inbox_notification",
    );
    const enq1 = await h.client.enqueueSteer({
      context_key: codexKey,
      epoch: h.client.epoch,
      group_id: "steer-idempotent",
    });
    const enq2 = await h.client.enqueueSteer({
      context_key: codexKey,
      epoch: h.client.epoch,
      group_id: "steer-idempotent",
    });
    expect(enq2.run_id).toBe(enq1.run_id);

    // TeamHub context.go:573-577 same-target rev+1 returns idempotent 200 OK
    // with zero conflictCount increment.
    const revBefore = h.storedContexts.get(codexKey)!.state_revision;
    const activated = await h.client.setContextResidency({
      context_key: codexKey,
      expected_revision: revBefore,
      target_residency: "active",
    });
    expect(activated.state_revision).toBe((BigInt(revBefore) + 1n).toString());
    const idempotentRepeat = await h.client.setContextResidency({
      context_key: codexKey,
      expected_revision: revBefore,
      target_residency: "active",
    });
    expect(idempotentRepeat.state_revision).toBe(activated.state_revision);
    expect(h.conflictCount()).toBe(0);

    // Running run reports has_pending_work=true, has_queued_runs=false (after
    // finishing the earlier steer-enqueued run), forbids illegal finish on
    // queued run, and forbids requeuing a terminal run.
    const claimedEnq = await h.client.claimRun({
      context_key: codexKey,
      epoch: h.client.epoch,
      claim_id: "claim-enq-cleanup",
    });
    expect(claimedEnq.claimed).toBe(true);
    if (claimedEnq.claimed && claimedEnq.run) {
      expect(claimedEnq.run.run_id).toBe(enq1.run_id);
      await h.client.finishRun({
        context_key: codexKey,
        epoch: h.client.epoch,
        run_id: enq1.run_id,
        terminal: { type: "succeeded" },
      });
    }
    h.enqueueRun(codexKey, "run-live", "msg-live", "Live run");
    await expect(
      h.client.finishRun({
        context_key: codexKey,
        epoch: h.client.epoch,
        run_id: "run-live",
        terminal: { type: "succeeded" },
      }),
    ).rejects.toMatchObject({ status: 409 });

    const claimed = await h.client.claimRun({
      context_key: codexKey,
      epoch: h.client.epoch,
      claim_id: "claim-live",
    });
    expect(claimed.claimed).toBe(true);
    const workState = await h.client.getWorkState(codexKey);
    expect(workState.has_pending_work).toBe(true);
    expect(workState.has_queued_runs).toBe(false);

    await h.client.finishRun({
      context_key: codexKey,
      epoch: h.client.epoch,
      run_id: "run-live",
      terminal: { type: "succeeded" },
    });
    await expect(
      h.client.requeueRun({
        context_key: codexKey,
        epoch: h.client.epoch,
        run_id: "run-live",
      }),
    ).rejects.toMatchObject({ status: 409 });
  });

  it("Round 4 P1-1: propagates pre-getContext observedBefore into inline authentication_required sweep so queued B and steered S arriving during blocked T=750s getContext are never killed", async () => {
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "Date", "performance"],
    });
    const agRefQ = refOf("agent-ag-r4-p1-1q", "room-ag-r4-p1-1q");
    const agKeyQ = encodeExecutionContextRef(agRefQ);
    const agRefS = refOf("agent-ag-r4-p1-1s", "room-ag-r4-p1-1s");
    const agKeyS = encodeExecutionContextRef(agRefS);

    // Round 5 P2-4: anchor interception strictly to the TRUE final retry at
    // T=750s (30+60+120+240+300s) rather than raw GET count (which fired early
    // at T=210s), and explicitly assert exact elapsed virtual time === 750_000ms.
    let interceptedQ = false;
    let interceptedS = false;
    let interceptedElapsedMsQ = -1;
    let interceptedElapsedMsS = -1;
    let restoreStartMs = 0;
    const blockedQ = deferredSignal();
    const blockedS = deferredSignal();
    const gateQ = deferredSignal();
    const gateS = deferredSignal();

    let restoreRetryFailedQ = false;
    let restoreRetryFailedS = false;
    let finishedBeforeQueuedInputQ = -1;
    let finishedBeforeQueuedInputS = -1;
    let reauthedForQueuedInput = false;
    const mcpGateAfterRestore = deferredSignal();

    const h = await createIsolatedHarness(
      [
        {
          agentId: "agent-ag-r4-p1-1q",
          roomId: "room-ag-r4-p1-1q",
          runtimeType: "antigravity",
          model: ANTIGRAVITY_MODEL,
          initialResidency: "active",
          queuedRunId: "run-ag-r4-p1-1q-a",
        },
        {
          agentId: "agent-ag-r4-p1-1s",
          roomId: "room-ag-r4-p1-1s",
          runtimeType: "antigravity",
          model: ANTIGRAVITY_MODEL,
          initialResidency: "active",
          queuedRunId: "run-ag-r4-p1-1s-a",
        },
      ],
      {
        initialAntigravityStatus: "error",
        mcpContextResolver: {
          resolve: async () => {
            if (
              restoreRetryFailedQ &&
              restoreRetryFailedS &&
              !reauthedForQueuedInput
            ) {
              await mcpGateAfterRestore.promise;
            }
            return {};
          },
        },
        onGetContext: async (contextKey, execute) => {
          const elapsed = restoreStartMs > 0 ? Date.now() - restoreStartMs : 0;
          if (contextKey === agKeyQ && !interceptedQ && elapsed >= 750_000) {
            interceptedQ = true;
            interceptedElapsedMsQ = elapsed;
            blockedQ.resolve();
            await gateQ.promise;
          }
          if (contextKey === agKeyS && !interceptedS && elapsed >= 750_000) {
            interceptedS = true;
            interceptedElapsedMsS = elapsed;
            blockedS.resolve();
            await gateS.promise;
          }
          return execute();
        },
      },
    );
    cleanups.push(h.cleanup);

    await h.application.startRuntimeState();
    restoreStartMs = Date.now();
    await h.application.agentManager.restore();

    // Advance retries 1..4 (30+60+120+240 = 450s), then advance to 750s so
    // the TRUE final retry #5 blocks inside getContext BEFORE requestActive.
    for (let elapsed = 0; elapsed < 750_000; elapsed += 30_000) {
      await vi.advanceTimersByTimeAsync(30_000);
      await h.sendHeartbeat();
    }
    await Promise.all([blockedQ.promise, blockedS.promise]);
    expect(interceptedElapsedMsQ).toBe(750_000);
    expect(interceptedElapsedMsS).toBe(750_000);

    // +510ms into blocked getContext: submit queued B and steered S with normal
    // wakes, AND switch Antigravity from error -> authentication_required so
    // requestActive enters the inline failure sweep path instead of exhaustion.
    await vi.advanceTimersByTimeAsync(510);
    h.enqueueRun(
      agKeyQ,
      "run-ag-r4-p1-1q-b",
      "msg-run-ag-r4-p1-1q-b",
      "Queued B during blocked T=750s getContext [msg-run-ag-r4-p1-1q-b]",
    );
    h.application.runWakes!.wake(agKeyQ, "queued");
    h.addCurrentEpochSteer(
      agKeyS,
      "steer-ag-r4-p1-1s-new",
      "msg-steer-ag-r4-p1-1s-new",
      "Steered S during blocked T=750s getContext [msg-steer-ag-r4-p1-1s-new]",
    );
    h.application.runWakes!.wake(agKeyS, "steered");
    await h.sendDiagnostics(
      makeDiagnostics({
        codexReady: true,
        antigravityStatus: "authentication_required",
      }),
    );

    // Hold re-auth until right after both restore_retry activations fail;
    // block queued_input pre-flight by intercepting logs as soon as
    // restore_retry finishes, OR intercept onGetWorkState so we verify
    // restore_retry NEVER even claims/kills B or S before queued_input starts.
    const origPush = h.logs.push.bind(h.logs);
    h.logs.push = (...items) => {
      const len = origPush(...items);
      for (const entry of items) {
        if (
          entry.event === "activation.failed" &&
          entry.fields.reason === "restore_retry"
        ) {
          if (entry.fields.contextKey === agKeyQ && !restoreRetryFailedQ) {
            restoreRetryFailedQ = true;
            finishedBeforeQueuedInputQ = h.finishedRuns.filter(
              (r) => r.contextKey === agKeyQ,
            ).length;
          }
          if (entry.fields.contextKey === agKeyS && !restoreRetryFailedS) {
            restoreRetryFailedS = true;
            finishedBeforeQueuedInputS = h.finishedRuns.filter(
              (r) => r.contextKey === agKeyS,
            ).length;
          }
          if (restoreRetryFailedQ && restoreRetryFailedS) {
            // Re-authenticate before queued_input activates so we also prove
            // B and S execute exact-once end-to-end!
            queueMicrotask(() => {
              if (!reauthedForQueuedInput) {
                reauthedForQueuedInput = true;
                void h
                  .sendDiagnostics(
                    makeDiagnostics({
                      codexReady: true,
                      antigravityStatus: "ready",
                    }),
                  )
                  .then(() => mcpGateAfterRestore.resolve());
              }
            });
          }
        }
      }
      return len;
    };

    // Unblock getContext: restore_retry must pass its pre-getContext
    // observedBefore through requestActive -> #activate -> #failQueuedRuns so
    // the stale inline sweep aborts WITHOUT killing A, B, or S!
    gateQ.resolve();
    gateS.resolve();
    await waitUntil(
      () => restoreRetryFailedQ && restoreRetryFailedS,
      "both stale restore_retry activations failed and aborted inline sweep",
    );

    // At the exact moment restore_retry exited with authentication_required
    // (before queued_input ran), NEITHER Context may have killed A, B, or S!
    expect(finishedBeforeQueuedInputQ).toBe(0);
    expect(finishedBeforeQueuedInputS).toBe(0);
    const restoreRetryAuthFailures = h.logs.filter(
      (entry) =>
        entry.event === "activation.failed" &&
        entry.fields.reason === "restore_retry" &&
        (entry.fields.error as { readonly name?: string } | undefined)?.name ===
          "LocalRuntimeAuthenticationRequiredError",
    );
    expect(restoreRetryAuthFailures).toHaveLength(2);

    // Re-authenticated Antigravity -> A(Q), B(Q), A(S), and S all execute
    // exact-once!
    await waitUntil(
      () =>
        h.finishedRuns.some((r) => r.runId === "run-ag-r4-p1-1q-a") &&
        h.finishedRuns.some((r) => r.runId === "run-ag-r4-p1-1q-b") &&
        h.finishedRuns.some((r) => r.runId === "run-ag-r4-p1-1s-a") &&
        h.finishedRuns.some((r) =>
          r.promptText.includes("msg-steer-ag-r4-p1-1s-new"),
        ),
      "all old and new inputs (A, queued B, and steered S) succeed after re-auth",
    );

    expect(h.runStatusCounts().failed).toBe(0);
    expect(
      h.operationStarts.filter((op) =>
        op.deliveredText.includes("msg-run-ag-r4-p1-1q-b"),
      ),
    ).toHaveLength(1);
    expect(
      h.finishedRuns.find((r) => r.runId === "run-ag-r4-p1-1q-b")?.terminal
        .type,
    ).toBe("succeeded");
    expect(
      h.finishedRuns.find((r) =>
        r.promptText.includes("msg-steer-ag-r4-p1-1s-new"),
      )?.terminal.type,
    ).toBe("succeeded");
  });

  it("Round 4 P1-2: authoritative input_sequence cutoff prevents same-ms kill, -500ms clock-lag kill, and +500ms clock-ahead 100x claim/requeue livelock", async () => {
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "Date", "performance"],
    });

    // Subcase A: same-ms steer S arriving before first getWorkState with
    // delayed wake is protected by sequence > maxInputSequence.
    const agRefA = refOf("agent-ag-r4-p1-2a", "room-ag-r4-p1-2a");
    const agKeyA = encodeExecutionContextRef(agRefA);
    let injectedSameMsSteer = false;

    const hA = await createIsolatedHarness(
      [
        {
          agentId: "agent-ag-r4-p1-2a",
          roomId: "room-ag-r4-p1-2a",
          runtimeType: "antigravity",
          model: ANTIGRAVITY_MODEL,
          initialResidency: "active",
          queuedRunId: "run-ag-r4-p1-2a-1",
        },
      ],
      {
        initialAntigravityStatus: "error",
        onGetWorkState: async (contextKey, execute) => {
          // Intercept the first getWorkState of the exhaustion sweep (after
          // restore has already run) and inject steer S at the exact same ms
          // WITHOUT delivering a wake!
          if (
            contextKey === agKeyA &&
            !injectedSameMsSteer &&
            Date.now() - startMsA >= 750_000
          ) {
            injectedSameMsSteer = true;
            hA.addCurrentEpochSteer(
              agKeyA,
              "steer-r4-p1-2a-same-ms",
              "msg-steer-r4-p1-2a-same-ms",
              "Same-ms steer before snapshot [msg-steer-r4-p1-2a-same-ms]",
            );
          }
          return execute();
        },
      },
    );
    cleanups.push(hA.cleanup);
    const startMsA = Date.now();
    await hA.application.startRuntimeState();
    await hA.application.agentManager.restore();

    for (let elapsed = 0; elapsed < 750_000; elapsed += 30_000) {
      await vi.advanceTimersByTimeAsync(30_000);
      await hA.sendHeartbeat();
    }
    await waitUntil(
      () => injectedSameMsSteer,
      "same-ms steer injected right before first exhaustion getWorkState",
    );
    await flushIO(10);

    // Same-ms steer must NEVER have been killed or enqueued into the old batch.
    expect(hA.steers.get("steer-r4-p1-2a-same-ms")?.settled).toBe(false);
    expect(
      hA.finishedRuns.filter((r) =>
        r.promptText.includes("msg-steer-r4-p1-2a-same-ms"),
      ),
    ).toEqual([]);

    // Runtime recovers -> both Run 1 and same-ms steer S execute exact-once!
    await hA.sendDiagnostics(
      makeDiagnostics({ codexReady: true, antigravityStatus: "ready" }),
    );
    await waitUntil(
      () =>
        hA.finishedRuns.some((r) => r.runId === "run-ag-r4-p1-2a-1") &&
        hA.finishedRuns.some((r) =>
          r.promptText.includes("msg-steer-r4-p1-2a-same-ms"),
        ),
      "Run 1 and same-ms steer S succeed after recovery",
    );
    expect(hA.runStatusCounts().failed).toBe(0);

    // Subcase B: TeamHub clock lagging -500ms behind node-services; B and S
    // committed 310ms into a blocked exhaustion snapshot (so their created_at
    // is 190ms EARLIER than node-services Date.now()) without wakes!
    const agRefB = refOf("agent-ag-r4-p1-2b", "room-ag-r4-p1-2b");
    const agKeyB = encodeExecutionContextRef(agRefB);
    const snapBlockedB = deferredSignal();
    const snapGateB = deferredSignal();
    let blockedSnapB = false;

    const hB = await createIsolatedHarness(
      [
        {
          agentId: "agent-ag-r4-p1-2b",
          roomId: "room-ag-r4-p1-2b",
          runtimeType: "antigravity",
          model: ANTIGRAVITY_MODEL,
          initialResidency: "active",
          queuedRunId: "run-ag-r4-p1-2b-1",
        },
      ],
      {
        initialAntigravityStatus: "error",
        clockSkewMs: -500,
        onGetWorkState: async (contextKey, execute) => {
          if (
            contextKey === agKeyB &&
            !blockedSnapB &&
            Date.now() - startMsB >= 750_000
          ) {
            blockedSnapB = true;
            snapBlockedB.resolve();
            await snapGateB.promise;
          }
          return execute();
        },
      },
    );
    cleanups.push(hB.cleanup);
    const startMsB = Date.now();
    await hB.application.startRuntimeState();
    await hB.application.agentManager.restore();

    for (let elapsed = 0; elapsed < 750_000; elapsed += 30_000) {
      await vi.advanceTimersByTimeAsync(30_000);
      await hB.sendHeartbeat();
    }
    await snapBlockedB.promise;
    await vi.advanceTimersByTimeAsync(310);
    hB.enqueueRun(
      agKeyB,
      "run-ag-r4-p1-2b-2",
      "msg-run-ag-r4-p1-2b-2",
      "Clock-lagged B [msg-run-ag-r4-p1-2b-2]",
    );
    hB.addCurrentEpochSteer(
      agKeyB,
      "steer-r4-p1-2b-lag",
      "msg-steer-r4-p1-2b-lag",
      "Clock-lagged S [msg-steer-r4-p1-2b-lag]",
    );
    snapGateB.resolve();
    await flushIO(10);

    // Neither B nor S may be killed despite created_at < node-services T!
    expect(hB.runs.get("run-ag-r4-p1-2b-2")?.status).toBe("queued");
    expect(hB.steers.get("steer-r4-p1-2b-lag")?.settled).toBe(false);
    expect(hB.finishedRuns.filter((r) => r.terminal.type === "failed")).toEqual(
      [],
    );

    await hB.sendDiagnostics(
      makeDiagnostics({ codexReady: true, antigravityStatus: "ready" }),
    );
    await waitUntil(
      () =>
        hB.finishedRuns.some((r) => r.runId === "run-ag-r4-p1-2b-1") &&
        hB.finishedRuns.some((r) => r.runId === "run-ag-r4-p1-2b-2") &&
        hB.finishedRuns.some((r) =>
          r.promptText.includes("msg-steer-r4-p1-2b-lag"),
        ),
      "clock-lagged A, B, and S all succeed after recovery",
    );
    expect(hB.runStatusCounts().failed).toBe(0);

    // Subcase C: TeamHub clock +500ms ahead, Codex ready but configured model
    // is NOT offered -> Run A must fail ONCE cleanly (zero 100x claim/requeue
    // livelock!).
    const codexRefC = refOf("agent-codex-r4-p1-2c", "room-codex-r4-p1-2c");
    const codexKeyC = encodeExecutionContextRef(codexRefC);
    let claimCountC = 0;
    let requeueCountC = 0;

    const hC = await createIsolatedHarness(
      [
        {
          agentId: "agent-codex-r4-p1-2c",
          roomId: "room-codex-r4-p1-2c",
          runtimeType: "codex",
          model: "codex-unoffered-model-xyz",
          initialResidency: "suspended",
        },
      ],
      {
        clockSkewMs: 500,
        onClaimRun: async (body, execute) => {
          if (body.context_key === codexKeyC) claimCountC += 1;
          return execute();
        },
        onRequeueRun: async (body, execute) => {
          if (body.context_key === codexKeyC) requeueCountC += 1;
          return execute();
        },
      },
    );
    cleanups.push(hC.cleanup);
    await hC.application.startRuntimeState();
    await hC.application.agentManager.restore();

    hC.enqueueRun(
      codexKeyC,
      "run-codex-r4-p1-2c-a",
      "msg-run-codex-r4-p1-2c-a",
      "Clock-ahead model mismatch [msg-run-codex-r4-p1-2c-a]",
    );
    hC.application.runWakes!.wake(codexKeyC, "queued");

    await waitUntil(
      () => hC.finishedRuns.some((r) => r.runId === "run-codex-r4-p1-2c-a"),
      "model mismatch Run A failed once cleanly despite +500ms clock skew",
    );
    await flushIO(10);

    // Exactly 1 claim for A (+1 empty claim terminating the loop), 0 requeues,
    // 1 failed terminal with model_not_offered!
    expect(requeueCountC).toBe(0);
    expect(claimCountC).toBeLessThanOrEqual(2);
    expect(hC.runStatusCounts()).toEqual({
      queued: 0,
      running: 0,
      succeeded: 0,
      failed: 1,
      canceled: 0,
    });
    const failedC = hC.finishedRuns.find(
      (r) => r.runId === "run-codex-r4-p1-2c-a",
    );
    expect(failedC?.terminal).toMatchObject({
      type: "failed",
      failure: { code: "model_not_offered" },
    });
  });

  it("Round 4 P1-3: production createRuntimeStatusPublisher openStatus blocked while sole ready arrives rechecks shouldAbort before finishLocalRun and requeues A for exact-once execution", async () => {
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "Date", "performance"],
    });
    const agRef = refOf("agent-ag-r4-p1-3", "room-ag-r4-p1-3");
    const agKey = encodeExecutionContextRef(agRef);
    const openStatusStarted = deferredSignal();
    const openStatusGate = deferredSignal();
    let interceptedOpenStatus = false;

    const h = await createIsolatedHarness(
      [
        {
          agentId: "agent-ag-r4-p1-3",
          roomId: "room-ag-r4-p1-3",
          runtimeType: "antigravity",
          model: ANTIGRAVITY_MODEL,
          initialResidency: "active",
          queuedRunId: "run-ag-r4-p1-3-a",
        },
      ],
      {
        initialAntigravityStatus: "error",
        useRealStatusPublisher: true,
        onOpenStatus: async (body, execute) => {
          if (
            body.context_key === agKey &&
            body.local_run_id === "run-ag-r4-p1-3-a" &&
            !interceptedOpenStatus
          ) {
            interceptedOpenStatus = true;
            openStatusStarted.resolve();
            await openStatusGate.promise;
          }
          return execute();
        },
      },
    );
    cleanups.push(h.cleanup);

    await h.application.startRuntimeState();
    await h.application.agentManager.restore();

    for (let elapsed = 0; elapsed < 750_000; elapsed += 30_000) {
      await vi.advanceTimersByTimeAsync(30_000);
      await h.sendHeartbeat();
    }
    await openStatusStarted.promise;

    // Sole ready event arrives AFTER claimRun(A) and BEFORE openStatus returns!
    await h.sendDiagnostics(
      makeDiagnostics({ codexReady: true, antigravityStatus: "ready" }),
    );
    await flushIO(4);

    // Unblock openStatus: post-openStatus shouldAbort guard MUST requeue A
    // instead of committing computer_unavailable failure!
    openStatusGate.resolve();
    await waitUntil(
      () => h.finishedRuns.some((r) => r.runId === "run-ag-r4-p1-3-a"),
      "Run A requeued after openStatus and succeeded exact-once",
    );

    expect(h.runStatusCounts()).toEqual({
      queued: 0,
      running: 0,
      succeeded: 1,
      failed: 0,
      canceled: 0,
    });
    expect(
      h.operationStarts.filter((op) => op.runId === "run-ag-r4-p1-3-a"),
    ).toHaveLength(1);
    expect(
      h.finishedRuns.find((r) => r.runId === "run-ag-r4-p1-3-a")?.terminal.type,
    ).toBe("succeeded");
  });

  it("Round 4 P2-1: unowned active write receipts (TeamHub context.go idempotent rev+1 and 409 conflict-reread rev+2) never roll back suspended or unbind on MCP failure", async () => {
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "Date", "performance"],
    });

    // Subcase A: 1 input arrives in flight during preparation active CAS with
    // delayed wake -> TeamHub context.go:573-577 returns idempotent 200 rev+1
    // with next_input_sequence advanced (0 -> 1).
    const codexRefA = refOf("agent-codex-r4-p2-1a", "room-codex-r4-p2-1a");
    const codexKeyA = encodeExecutionContextRef(codexRefA);
    let injectedInFlightA = false;
    let mcpCallsA = 0;

    const hA = await createIsolatedHarness(
      [
        {
          agentId: "agent-codex-r4-p2-1a",
          roomId: "room-codex-r4-p2-1a",
          runtimeType: "codex",
          model: "codex-default",
          initialResidency: "suspended",
        },
      ],
      {
        mcpContextResolver: {
          resolve: async () => {
            mcpCallsA += 1;
            if (mcpCallsA === 1) {
              throw new TeamHubMcpContextResolverError("resolver_unavailable");
            }
            return {};
          },
        },
        onSetContextResidency: async (body, execute) => {
          if (
            body.context_key === codexKeyA &&
            body.target_residency === "active" &&
            !injectedInFlightA
          ) {
            injectedInFlightA = true;
            // Commit input B1 in TeamHub BEFORE preparation CAS executes:
            // rev 1 -> 2, target_residency -> active, next_input_sequence -> 1.
            // TeamHub returns idempotent 200 OK (rev 2, seq 1) with zero 409!
            hA.enqueueRun(
              codexKeyA,
              "run-codex-r4-p2-1a-b1",
              "msg-run-codex-r4-p2-1a-b1",
              "In-flight rev+1 input [msg-run-codex-r4-p2-1a-b1]",
              { activateContext: true },
            );
          }
          return execute();
        },
      },
    );
    cleanups.push(hA.cleanup);
    await hA.application.startRuntimeState();
    await hA.application.agentManager.restore();

    hA.application.prepareRuntimeContextForPresence(codexKeyA);
    await waitUntil(
      () =>
        hA.logs.some(
          (entry) => entry.event === "binding.presence_preparation_abandoned",
        ),
      "presence preparation abandoned after MCP failure",
    );
    await flushIO(6);

    // Must NEVER write suspended or unbind!
    expect(
      hA.residencyWrites.filter(
        (w) => w.contextKey === codexKeyA && w.targetResidency === "suspended",
      ),
    ).toEqual([]);
    expect(
      hA.logs.filter((entry) => entry.event === "binding.unbound"),
    ).toEqual([]);
    expect(hA.storedContexts.get(codexKeyA)?.target_residency).toBe("active");
    expect(hA.storedContexts.get(codexKeyA)?.state_revision).toBe("2");

    // Delayed queued wake arrives -> B1 completes exact-once!
    hA.application.runWakes!.wake(codexKeyA, "queued");
    await waitUntil(
      () => hA.finishedRuns.some((r) => r.runId === "run-codex-r4-p2-1a-b1"),
      "B1 succeeds exact-once after rev+1 ownership-denied prep abandonment",
    );
    expect(hA.runStatusCounts().succeeded).toBe(1);

    // Subcase B: 2 inputs arrive in flight during preparation active CAS ->
    // rev 1 -> 3 (409 Conflict), conflict reread adopts active without write
    // ownership receipt!
    const codexRefB = refOf("agent-codex-r4-p2-1b", "room-codex-r4-p2-1b");
    const codexKeyB = encodeExecutionContextRef(codexRefB);
    let injectedInFlightB = false;
    let mcpCallsB = 0;

    const hB = await createIsolatedHarness(
      [
        {
          agentId: "agent-codex-r4-p2-1b",
          roomId: "room-codex-r4-p2-1b",
          runtimeType: "codex",
          model: "codex-default",
          initialResidency: "suspended",
        },
      ],
      {
        mcpContextResolver: {
          resolve: async () => {
            mcpCallsB += 1;
            if (mcpCallsB === 1) {
              throw new TeamHubMcpContextResolverError("resolver_unavailable");
            }
            return {};
          },
        },
        onSetContextResidency: async (body, execute) => {
          if (
            body.context_key === codexKeyB &&
            body.target_residency === "active" &&
            !injectedInFlightB
          ) {
            injectedInFlightB = true;
            hB.enqueueRun(
              codexKeyB,
              "run-codex-r4-p2-1b-b1",
              "msg-run-codex-r4-p2-1b-b1",
              "In-flight rev+2 input 1 [msg-run-codex-r4-p2-1b-b1]",
              { activateContext: true },
            );
            hB.enqueueRun(
              codexKeyB,
              "run-codex-r4-p2-1b-b2",
              "msg-run-codex-r4-p2-1b-b2",
              "In-flight rev+2 input 2 [msg-run-codex-r4-p2-1b-b2]",
              { activateContext: true },
            );
          }
          return execute();
        },
      },
    );
    cleanups.push(hB.cleanup);
    await hB.application.startRuntimeState();
    await hB.application.agentManager.restore();

    hB.application.prepareRuntimeContextForPresence(codexKeyB);
    await waitUntil(
      () =>
        hB.logs.some(
          (entry) => entry.event === "binding.presence_preparation_abandoned",
        ),
      "presence preparation abandoned after 409 conflict-reread active + MCP failure",
    );
    await flushIO(6);

    expect(
      hB.residencyWrites.filter(
        (w) => w.contextKey === codexKeyB && w.targetResidency === "suspended",
      ),
    ).toEqual([]);
    expect(
      hB.logs.filter((entry) => entry.event === "binding.unbound"),
    ).toEqual([]);
    expect(hB.storedContexts.get(codexKeyB)?.target_residency).toBe("active");
    expect(hB.storedContexts.get(codexKeyB)?.state_revision).toBe("3");

    hB.application.runWakes!.wake(codexKeyB, "queued");
    await waitUntil(
      () =>
        hB.finishedRuns.some((r) => r.runId === "run-codex-r4-p2-1b-b1") &&
        hB.finishedRuns.some((r) => r.runId === "run-codex-r4-p2-1b-b2"),
      "B1 and B2 succeed exact-once after conflict-reread prep abandonment",
    );
    expect(hB.runStatusCounts().succeeded).toBe(2);
  });

  it("Round 4 P2-2: registry.close() immediately aborts detached stateFactory getWorkState after binding.unbound and aborts blocked openStatus", async () => {
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "Date", "performance"],
    });

    // Subcase A: real binding.unbound -> detached stateFactory blocked inside
    // getWorkState during initialize(signal) -> close() exits immediately!
    const agRefA = refOf("agent-ag-r4-p2-2a", "room-ag-r4-p2-2a");
    const agKeyA = encodeExecutionContextRef(agRefA);
    let claimCallsA = 0;
    let blockDetachedWorkState = false;
    const detachedWorkStateBlocked = deferredSignal();
    let detachedWorkStateAborted = false;

    const hA = await createIsolatedHarness(
      [
        {
          agentId: "agent-ag-r4-p2-2a",
          roomId: "room-ag-r4-p2-2a",
          runtimeType: "antigravity",
          model: ANTIGRAVITY_MODEL,
          initialResidency: "active",
          queuedRunId: "run-ag-r4-p2-2a-1",
        },
      ],
      {
        initialAntigravityStatus: "error",
        onClaimRun: async (body, execute) => {
          if (body.context_key === agKeyA) {
            claimCallsA += 1;
            if (claimCallsA === 1) {
              await execute();
              throw new TeamHubRuntimeStateError(
                null,
                "lost claim ack",
                undefined,
                true,
              );
            }
          }
          return execute();
        },
        onGetWorkState: async (contextKey, execute, signal) => {
          if (contextKey === agKeyA && blockDetachedWorkState) {
            blockDetachedWorkState = false;
            detachedWorkStateBlocked.resolve();
            return new Promise((_resolve, reject) => {
              const onAbort = () => {
                detachedWorkStateAborted = true;
                reject(
                  new TeamHubRuntimeStateError(
                    null,
                    "aborted detached getWorkState",
                    undefined,
                    true,
                  ),
                );
              };
              if (signal?.aborted) {
                onAbort();
                return;
              }
              signal?.addEventListener("abort", onAbort, { once: true });
            });
          }
          return execute();
        },
      },
    );
    cleanups.push(hA.cleanup);
    await hA.application.startRuntimeState();
    await hA.application.agentManager.restore();

    for (let elapsed = 0; elapsed < 750_000; elapsed += 30_000) {
      await vi.advanceTimersByTimeAsync(30_000);
      await hA.sendHeartbeat();
    }
    await waitUntil(
      () => claimCallsA === 1,
      "initial lost-ack claim committed on TeamHub",
    );

    // Real binding.unbound via membership_epoch_id rebind.
    hA.rebindMembershipEpoch(agKeyA, "membership-r4-p2-2a-2");
    await hA.application.refreshRuntimeContext(agKeyA);
    await waitUntil(
      () =>
        hA.logs.some(
          (entry) =>
            entry.event === "binding.unbound" &&
            entry.fields.contextKey === agKeyA,
        ),
      "binding.unbound removed live ContextExecutor before detached reconcile",
    );

    blockDetachedWorkState = true;
    await vi.advanceTimersByTimeAsync(1_500);
    await detachedWorkStateBlocked.promise;

    // close() must abort detached stateFactory getWorkState immediately!
    await hA.application.agentManager.close();
    expect(detachedWorkStateAborted).toBe(true);

    // Subcase B: blocked openStatus in production createRuntimeStatusPublisher
    // must abort immediately on close()!
    const agRefB = refOf("agent-ag-r4-p2-2b", "room-ag-r4-p2-2b");
    const agKeyB = encodeExecutionContextRef(agRefB);
    const openStatusBlocked = deferredSignal();
    let openStatusAborted = false;

    const hB = await createIsolatedHarness(
      [
        {
          agentId: "agent-ag-r4-p2-2b",
          roomId: "room-ag-r4-p2-2b",
          runtimeType: "antigravity",
          model: ANTIGRAVITY_MODEL,
          initialResidency: "active",
          queuedRunId: "run-ag-r4-p2-2b-1",
        },
      ],
      {
        initialAntigravityStatus: "error",
        useRealStatusPublisher: true,
        onOpenStatus: async (body, _execute, signal) => {
          if (body.context_key === agKeyB) {
            openStatusBlocked.resolve();
            return new Promise((_resolve, reject) => {
              const onAbort = () => {
                openStatusAborted = true;
                reject(
                  new TeamHubRuntimeStateError(
                    null,
                    "aborted openStatus on close",
                    undefined,
                    true,
                  ),
                );
              };
              if (signal?.aborted) {
                onAbort();
                return;
              }
              signal?.addEventListener("abort", onAbort, { once: true });
            });
          }
          return _execute();
        },
      },
    );
    cleanups.push(hB.cleanup);
    await hB.application.startRuntimeState();
    await hB.application.agentManager.restore();

    for (let elapsed = 0; elapsed < 750_000; elapsed += 30_000) {
      await vi.advanceTimersByTimeAsync(30_000);
      await hB.sendHeartbeat();
    }
    await openStatusBlocked.promise;

    await hB.application.agentManager.close();
    expect(openStatusAborted).toBe(true);
  });

  it("Round 4 P2-3: inline snapshot_unavailable preserves in-flight sole ready (activates immediately with zero 32s scan wait) and pauses persistent 503 until recovery", async () => {
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "Date", "performance"],
    });

    // Subcase A: sole ready arrives while initial inline authentication_required
    // getWorkState is blocked, then getWorkState rejects 503 -> Run A executes
    // IMMEDIATELY with ZERO timer advance (no 29s/32s wait for scanNow)!
    const agRefA = refOf("agent-ag-r4-p2-3a", "room-ag-r4-p2-3a");
    const agKeyA = encodeExecutionContextRef(agRefA);
    const sweepReadStarted = deferredSignal();
    const sweepReadGate = deferredSignal();
    let getWorkStateCountA = 0;

    const hA = await createIsolatedHarness(
      [
        {
          agentId: "agent-ag-r4-p2-3a",
          roomId: "room-ag-r4-p2-3a",
          runtimeType: "antigravity",
          model: ANTIGRAVITY_MODEL,
          initialResidency: "suspended",
        },
      ],
      {
        initialAntigravityStatus: "authentication_required",
        onGetWorkState: async (contextKey, execute) => {
          if (contextKey === agKeyA) {
            getWorkStateCountA += 1;
            // Call 1: context.open(); Call 2: inline failure sweep
            // #settleOrphanedSteersForFailure!
            if (getWorkStateCountA === 2) {
              sweepReadStarted.resolve();
              await sweepReadGate.promise;
              throw new TeamHubRuntimeStateError(
                503,
                "inline sweep snapshot 503",
                "UNAVAILABLE",
                true,
              );
            }
          }
          return execute();
        },
      },
    );
    cleanups.push(hA.cleanup);
    await hA.application.startRuntimeState();
    await hA.application.agentManager.restore();

    hA.enqueueRun(
      agKeyA,
      "run-ag-r4-p2-3a-1",
      "msg-run-ag-r4-p2-3a-1",
      "Inline auth 503 + in-flight ready [msg-run-ag-r4-p2-3a-1]",
    );
    hA.application.runWakes!.wake(agKeyA, "queued");
    await sweepReadStarted.promise;

    // Sole ready arrives while initial inline sweep getWorkState is blocked!
    await hA.sendDiagnostics(
      makeDiagnostics({ codexReady: true, antigravityStatus: "ready" }),
    );
    await flushIO(4);

    // Reject getWorkState with 503 -> must NOT drop ready; Run A must execute
    // IMMEDIATELY with ZERO timer advance (no 29s/32s wait for scanNow)!
    sweepReadGate.resolve();
    await waitUntil(
      () => hA.finishedRuns.some((r) => r.runId === "run-ag-r4-p2-3a-1"),
      "Run A executes immediately with zero timer advance after in-flight ready + 503",
    );
    expect(hA.runStatusCounts()).toEqual({
      queued: 0,
      running: 0,
      succeeded: 1,
      failed: 0,
      canceled: 0,
    });

    // Subcase B: when Antigravity remains authentication_required under
    // persistent 503 snapshot_unavailable, exhaust 5 bounded backoff retries
    // (1s+2s+4s+8s+16s = 31s), pause cleanly in await_recovery /
    // snapshot_unavailable, suppress 1h waiting-scan storm, and recover
    // IMMEDIATELY upon re-auth!
    const agRefB = refOf("agent-ag-r4-p2-3b", "room-ag-r4-p2-3b");
    const agKeyB = encodeExecutionContextRef(agRefB);
    let getWorkStateCountB = 0;
    let failSnapshotPersistent503 = true;

    const hB = await createIsolatedHarness(
      [
        {
          agentId: "agent-ag-r4-p2-3b",
          roomId: "room-ag-r4-p2-3b",
          runtimeType: "antigravity",
          model: ANTIGRAVITY_MODEL,
          initialResidency: "suspended",
        },
      ],
      {
        initialAntigravityStatus: "authentication_required",
        onGetWorkState: async (contextKey, execute) => {
          if (contextKey === agKeyB) {
            getWorkStateCountB += 1;
            // Call 1: context.open(); Calls 2+: persistent 503 during inline
            // sweep snapshots until cleared upon recovery.
            if (getWorkStateCountB >= 2 && failSnapshotPersistent503) {
              throw new TeamHubRuntimeStateError(
                503,
                "persistent snapshot 503 while still unauthenticated",
                "UNAVAILABLE",
                true,
              );
            }
          }
          return execute();
        },
      },
    );
    cleanups.push(hB.cleanup);
    await hB.application.startRuntimeState();
    await hB.application.agentManager.restore();

    if (!(hB.application.agentManager instanceof ExecutorRegistry)) {
      throw new Error("Expected ExecutorRegistry instance");
    }
    const registryB = hB.application.agentManager;

    hB.enqueueRun(
      agKeyB,
      "run-ag-r4-p2-3b-1",
      "msg-run-ag-r4-p2-3b-1",
      "Persistent 503 snapshot_unavailable [msg-run-ag-r4-p2-3b-1]",
    );
    hB.application.runWakes!.wake(agKeyB, "queued");
    // Advance past the 5 bounded backoff retries (1+2+4+8+16 = 31s).
    for (let elapsed = 0; elapsed < 35_000; elapsed += 1_000) {
      await vi.advanceTimersByTimeAsync(1_000);
      await flushIO(2);
    }
    await waitUntil(
      () =>
        hB.logs.some(
          (entry) =>
            entry.event === "activation.claim_reconcile_paused" &&
            entry.fields.reason === "snapshot_unavailable",
        ),
      "persistent inline 503 exhausted 5 bounded retries and paused cleanly in await_recovery",
    );
    const pausedState = registryB.inspectPendingClaimReconcile(agRefB);
    expect(pausedState?.mode).toBe("await_recovery");
    expect(pausedState?.pausedReason).toBe("snapshot_unavailable");
    expect(pausedState?.attempts).toBe(5);

    const workStateCallsAfterPause = getWorkStateCountB;
    for (let elapsed = 0; elapsed < 3_600_000; elapsed += 60_000) {
      await vi.advanceTimersByTimeAsync(60_000);
      await hB.sendHeartbeat();
      await hB.application.runWakes!.scanNow();
      await flushIO(2);
    }
    expect(getWorkStateCountB).toBe(workStateCallsAfterPause);

    // Clear 503 and re-authenticate Antigravity -> Run executes IMMEDIATELY!
    failSnapshotPersistent503 = false;
    await hB.sendDiagnostics(
      makeDiagnostics({ codexReady: true, antigravityStatus: "ready" }),
    );
    await waitUntil(
      () => hB.finishedRuns.some((r) => r.runId === "run-ag-r4-p2-3b-1"),
      "Run executes immediately upon re-auth from snapshot_unavailable pause",
    );
    expect(hB.runStatusCounts()).toEqual({
      queued: 0,
      running: 0,
      succeeded: 1,
      failed: 0,
      canceled: 0,
    });
  });

  it("Round 4 P2-4: reclaims lastExhaustedSuspendAt together with input revision maps upon NATURAL idle release (before any context_deleted)", async () => {
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "Date", "performance"],
    });
    const agRef = refOf("agent-ag-r4-p2-4", "room-ag-r4-p2-4");
    const agKey = encodeExecutionContextRef(agRef);

    const h = await createIsolatedHarness(
      [
        {
          agentId: "agent-ag-r4-p2-4",
          roomId: "room-ag-r4-p2-4",
          runtimeType: "antigravity",
          model: ANTIGRAVITY_MODEL,
          initialResidency: "active",
          queuedRunId: "run-ag-r4-p2-4-1",
        },
      ],
      {
        initialAntigravityStatus: "error",
      },
    );
    cleanups.push(h.cleanup);

    await h.application.startRuntimeState();
    await h.application.agentManager.restore();

    if (!(h.application.agentManager instanceof ExecutorRegistry)) {
      throw new Error("Expected ExecutorRegistry instance");
    }
    const registry = h.application.agentManager;

    // Exhaust retries at T=750s (30+60+120+240+300) so Run A fails
    // computer_unavailable, Context suspends, and naturally releases via
    // releaseIfIdle -> binding.unbound (ZERO terminal_reason / context_deleted).
    for (let elapsed = 0; elapsed < 760_000; elapsed += 30_000) {
      await vi.advanceTimersByTimeAsync(30_000);
      await h.sendHeartbeat();
    }
    await waitUntil(
      () =>
        h.storedContexts.get(agKey)?.target_residency === "suspended" &&
        h.finishedRuns.some((r) => r.runId === "run-ag-r4-p2-4-1") &&
        h.logs.some(
          (entry) =>
            entry.event === "binding.unbound" &&
            entry.fields.contextKey === agKey,
        ),
      "exhaustion finished Run A, suspended Context, and naturally unbound it",
    );

    // Round 5 P2-4: BEFORE injecting any terminal/context_deleted event, prove
    // natural release alone reclaims EVERY tracking map (both input revision
    // tables AND #lastExhaustedSuspendAt) to 0 even after advancing 1 full hour!
    expect(h.storedContexts.get(agKey)?.terminal_reason).toBeUndefined();
    await vi.advanceTimersByTimeAsync(3_600_000);
    await flushIO(6);

    expect(registry.retainedInputRevisionTrackingSize()).toEqual({
      wakeRevisions: 0,
      freshInputRevisions: 0,
    });
    expect(registry.retainedExhaustedSuspendTrackingSize()).toBe(0);
  });

  it("Round 5 P1-1: preparation active CAS freezes and propagates pre-CAS attemptObservation into inline sweep so queued B and steered B are never killed across restart_restore and room_presence (all 4 combinations)", async () => {
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "Date", "performance"],
    });

    for (const prepKind of ["restart_restore", "room_presence"] as const) {
      const specs: Array<{
        readonly label: string;
        readonly ref: ExecutionContextRef;
        readonly key: string;
        readonly inputKind: "queued" | "steered";
      }> = [
        {
          label: `${prepKind} + queued`,
          ref: refOf(
            `agent-ag-r5-p1-1-${prepKind}-q`,
            `room-ag-r5-p1-1-${prepKind}-q`,
          ),
          key: encodeExecutionContextRef(
            refOf(
              `agent-ag-r5-p1-1-${prepKind}-q`,
              `room-ag-r5-p1-1-${prepKind}-q`,
            ),
          ),
          inputKind: "queued",
        },
        {
          label: `${prepKind} + steered`,
          ref: refOf(
            `agent-ag-r5-p1-1-${prepKind}-s`,
            `room-ag-r5-p1-1-${prepKind}-s`,
          ),
          key: encodeExecutionContextRef(
            refOf(
              `agent-ag-r5-p1-1-${prepKind}-s`,
              `room-ag-r5-p1-1-${prepKind}-s`,
            ),
          ),
          inputKind: "steered",
        },
      ];

      const casBlocked = new Map(
        specs.map((s) => [s.key, deferredSignal()] as const),
      );
      const casGate = deferredSignal();
      const blockedKeys = new Set<string>();
      const prepFailedKeys = new Set<string>();
      const finishedAtPrepFailure = new Map<string, number>();
      let reauthed = false;
      const mcpWaitForReauth = deferredSignal();

      const h = await createIsolatedHarness(
        specs.map((s) => ({
          agentId: s.ref.agentId,
          roomId: s.ref.kind === "meta" ? s.ref.roomId : "",
          runtimeType: "antigravity" as const,
          model: ANTIGRAVITY_MODEL,
          initialResidency: "suspended" as const,
        })),
        {
          initialAntigravityStatus: "ready",
          mcpContextResolver: {
            resolve: async () => {
              if (prepFailedKeys.size === specs.length && !reauthed) {
                await mcpWaitForReauth.promise;
              }
              return {};
            },
          },
          onSetContextResidency: async (body, execute) => {
            if (
              body.target_residency === "active" &&
              !blockedKeys.has(body.context_key) &&
              casBlocked.has(body.context_key)
            ) {
              blockedKeys.add(body.context_key);
              casBlocked.get(body.context_key)!.resolve();
              await casGate.promise;
            }
            return execute();
          },
        },
      );
      cleanups.push(async () => {
        casGate.resolve();
        mcpWaitForReauth.resolve();
        await h.cleanup();
      });

      await h.application.startRuntimeState();
      await h.application.agentManager.restore();

      // Trigger the real production entrypoint for restart_restore or
      // room_presence; both block at their preparation active CAS write!
      let restorePromise: Promise<void> | undefined;
      const restoreController = new AbortController();
      if (prepKind === "restart_restore") {
        restorePromise = h.application.restoreRecentlyUsedRuntimeContexts(
          restoreController.signal,
        );
      } else {
        for (const spec of specs) {
          h.application.prepareRuntimeContextForPresence(spec.key);
        }
      }
      cleanups.push(async () => {
        restoreController.abort();
      });
      await Promise.all([...casBlocked.values()].map((d) => d.promise));

      // While preparation active CAS is blocked: submit queued B and steered B
      // with normal wakes, AND switch Antigravity ready -> authentication_required.
      for (const spec of specs) {
        if (spec.inputKind === "queued") {
          h.enqueueRun(
            spec.key,
            `run-${spec.ref.agentId}-b`,
            `msg-${spec.ref.agentId}-b`,
            `Queued B during ${spec.label} [msg-${spec.ref.agentId}-b]`,
            { activateContext: true },
          );
          h.application.runWakes!.wake(spec.key, "queued");
        } else {
          h.addCurrentEpochSteer(
            spec.key,
            `steer-${spec.ref.agentId}-b`,
            `msg-${spec.ref.agentId}-b`,
            `Steered B during ${spec.label} [msg-${spec.ref.agentId}-b]`,
            "trusted_inbox_notification",
            { activateContext: true },
          );
          h.application.runWakes!.wake(spec.key, "steered");
        }
      }
      await h.sendDiagnostics(
        makeDiagnostics({
          codexReady: true,
          antigravityStatus: "authentication_required",
        }),
      );

      // Re-authenticate right when preparation logs activation.failed (before
      // queued_input runs) and capture finishedRuns at that exact moment!
      const origPush = h.logs.push.bind(h.logs);
      h.logs.push = (...items) => {
        const len = origPush(...items);
        for (const entry of items) {
          if (
            entry.event === "activation.failed" &&
            entry.fields.reason === prepKind &&
            typeof entry.fields.contextKey === "string"
          ) {
            const ck = entry.fields.contextKey;
            if (!prepFailedKeys.has(ck)) {
              prepFailedKeys.add(ck);
              finishedAtPrepFailure.set(
                ck,
                h.finishedRuns.filter((r) => r.contextKey === ck).length,
              );
              if (prepFailedKeys.size === specs.length) {
                queueMicrotask(() => {
                  if (!reauthed) {
                    reauthed = true;
                    void h
                      .sendDiagnostics(
                        makeDiagnostics({
                          codexReady: true,
                          antigravityStatus: "ready",
                        }),
                      )
                      .then(() => mcpWaitForReauth.resolve());
                  }
                });
              }
            }
          }
        }
        return len;
      };

      casGate.resolve();
      if (restorePromise) await restorePromise;
      await waitUntil(
        () => prepFailedKeys.size === specs.length,
        `${prepKind}: both preparation activations failed and aborted inline sweep`,
      );

      // ZERO inputs may have been killed during preparation's inline sweep!
      for (const spec of specs) {
        expect(finishedAtPrepFailure.get(spec.key)).toBe(0);
      }

      // After re-authentication, BOTH queued B and steered B succeed exact-once!
      await waitUntil(
        () =>
          specs.every((spec) =>
            h.finishedRuns.some((r) =>
              r.promptText.includes(`msg-${spec.ref.agentId}-b`),
            ),
          ),
        `${prepKind}: queued B and steered B executed exact-once after re-auth`,
      );
      expect(h.runStatusCounts()).toEqual({
        queued: 0,
        running: 0,
        succeeded: 2,
        failed: 0,
        canceled: 0,
      });
      for (const spec of specs) {
        expect(
          h.operationStarts.filter((op) =>
            op.deliveredText.includes(`msg-${spec.ref.agentId}-b`),
          ),
        ).toHaveLength(1);
      }
    }
  });

  it("Round 5 P1-2: stale cache never widens frozen sequence ceiling via post-start getContext (covers both T=750s exhaustion and warm-context inline auth sweep under -500ms skew)", async () => {
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "Date", "performance"],
    });

    // Subcase A: T=748s B + wake expires cache; T=750s getContext blocks;
    // +310ms C & S arrive with delayed wakes (-500ms clock skew, seq -> 4);
    // releasing getContext MUST NOT widen ceiling to 4 -> ZERO runs killed!
    const agRefA = refOf("agent-ag-r5-p1-2a", "room-ag-r5-p1-2a");
    const agKeyA = encodeExecutionContextRef(agRefA);
    let restoreStartMsA = 0;
    let interceptedT750 = false;
    const t750Blocked = deferredSignal();
    const t750Gate = deferredSignal();

    const hA = await createIsolatedHarness(
      [
        {
          agentId: "agent-ag-r5-p1-2a",
          roomId: "room-ag-r5-p1-2a",
          runtimeType: "antigravity",
          model: ANTIGRAVITY_MODEL,
          initialResidency: "active",
          queuedRunId: "run-ag-r5-p1-2a-a",
        },
      ],
      {
        initialAntigravityStatus: "error",
        clockSkewMs: -500,
        onGetContext: async (contextKey, execute) => {
          const elapsed =
            restoreStartMsA > 0 ? Date.now() - restoreStartMsA : 0;
          if (contextKey === agKeyA && !interceptedT750 && elapsed >= 750_000) {
            interceptedT750 = true;
            t750Blocked.resolve();
            await t750Gate.promise;
          }
          return execute();
        },
      },
    );
    cleanups.push(hA.cleanup);
    await hA.application.startRuntimeState();
    restoreStartMsA = Date.now();
    await hA.application.agentManager.restore();

    // Advance to T=748s (just before final T=750s retry).
    for (let elapsed = 0; elapsed < 720_000; elapsed += 30_000) {
      await vi.advanceTimersByTimeAsync(30_000);
      await hA.sendHeartbeat();
    }
    await vi.advanceTimersByTimeAsync(28_000);
    // At T=748s enqueue B + wake -> marks store cache stale!
    hA.enqueueRun(
      agKeyA,
      "run-ag-r5-p1-2a-b",
      "msg-run-ag-r5-p1-2a-b",
      "B at T=748s expiring cache [msg-run-ag-r5-p1-2a-b]",
      { inputMode: "document" },
    );
    hA.application.runWakes!.wake(agKeyA, "queued");
    await flushIO(4);

    // Advance 2s to T=750s -> final retry blocks inside getContext!
    await vi.advanceTimersByTimeAsync(2_000);
    await t750Blocked.promise;

    // +310ms while T=750s getContext is blocked: C (seq 3) and S (seq 4) commit
    // with delayed wakes (next_input_sequence advances to 4)!
    await vi.advanceTimersByTimeAsync(310);
    hA.enqueueRun(
      agKeyA,
      "run-ag-r5-p1-2a-c",
      "msg-run-ag-r5-p1-2a-c",
      "C arriving during blocked T=750s read [msg-run-ag-r5-p1-2a-c]",
      { inputMode: "document" },
    );
    hA.addCurrentEpochSteer(
      agKeyA,
      "steer-ag-r5-p1-2a-s",
      "msg-steer-ag-r5-p1-2a-s",
      "S arriving during blocked T=750s read [msg-steer-ag-r5-p1-2a-s]",
      "trusted_inbox_notification",
      { inputMode: "document" },
    );
    expect(hA.storedContexts.get(agKeyA)?.next_input_sequence).toBe("4");

    // Unblock T=750s getContext: exhaustion sweep MUST abandon (boundary_unknown)
    // instead of widening its ceiling to 4! ZERO runs may be failed!
    t750Gate.resolve();
    await waitUntil(
      () =>
        hA.logs.some(
          (entry) =>
            entry.event ===
            "activation.restore_exhaustion_snapshot_unavailable",
        ),
      "exhaustion abandoned uncertain sweep instead of widening sequence ceiling",
    );
    await flushIO(6);
    expect(hA.finishedRuns).toEqual([]);

    // Runtime recovers -> A, B, C, and S ALL execute exact-once!
    await hA.sendDiagnostics(
      makeDiagnostics({ codexReady: true, antigravityStatus: "ready" }),
    );
    await waitUntil(
      () =>
        hA.finishedRuns.some((r) => r.runId === "run-ag-r5-p1-2a-a") &&
        hA.finishedRuns.some((r) => r.runId === "run-ag-r5-p1-2a-b") &&
        hA.finishedRuns.some((r) => r.runId === "run-ag-r5-p1-2a-c") &&
        hA.finishedRuns.some((r) =>
          r.promptText.includes("msg-steer-ag-r5-p1-2a-s"),
        ),
      "A, B, C, and S all succeed after recovery",
    );
    expect(hA.runStatusCounts()).toEqual({
      queued: 0,
      running: 0,
      succeeded: 4,
      failed: 0,
      canceled: 0,
    });

    // Subcase B: warm active Context inline authentication_required sweep with
    // stale cache: must abandon Round 1 (zero runs killed while post-abandon
    // refresh getContext is blocked and C/S arrive) and execute all on re-auth!
    const agRefB = refOf("agent-ag-r5-p1-2b", "room-ag-r5-p1-2b");
    const agKeyB = encodeExecutionContextRef(agRefB);
    let blockWarmRefresh = false;
    const warmRefreshBlocked = deferredSignal();
    const warmRefreshGate = deferredSignal();

    const hB = await createIsolatedHarness(
      [
        {
          agentId: "agent-ag-r5-p1-2b",
          roomId: "room-ag-r5-p1-2b",
          runtimeType: "antigravity",
          model: ANTIGRAVITY_MODEL,
          initialResidency: "active",
        },
      ],
      {
        initialAntigravityStatus: "authentication_required",
        clockSkewMs: -500,
        onGetContext: async (contextKey, execute) => {
          if (contextKey === agKeyB && blockWarmRefresh) {
            blockWarmRefresh = false;
            warmRefreshBlocked.resolve();
            await warmRefreshGate.promise;
          }
          return execute();
        },
      },
    );
    cleanups.push(hB.cleanup);
    await hB.application.startRuntimeState();
    await hB.application.agentManager.restore().catch(() => undefined);
    // Materialize a genuinely warm active Context before injecting B + wake.
    await hB.application.agentManager.ensureBinding(agRefB);
    await flushIO(6);

    // Warm active Context gets B + wake while cache is stale -> Round 1 must
    // abandon without widening and fire background refresh getContext!
    blockWarmRefresh = true;
    hB.enqueueRun(
      agKeyB,
      "run-ag-r5-p1-2b-b",
      "msg-run-ag-r5-p1-2b-b",
      "Warm Context B [msg-run-ag-r5-p1-2b-b]",
    );
    hB.application.runWakes!.wake(agKeyB, "queued");
    await warmRefreshBlocked.promise;

    // While background refresh is blocked, C & S arrive with delayed wakes.
    await vi.advanceTimersByTimeAsync(310);
    hB.enqueueRun(
      agKeyB,
      "run-ag-r5-p1-2b-c",
      "msg-run-ag-r5-p1-2b-c",
      "Warm Context C during refresh [msg-run-ag-r5-p1-2b-c]",
    );
    hB.addCurrentEpochSteer(
      agKeyB,
      "steer-ag-r5-p1-2b-s",
      "msg-steer-ag-r5-p1-2b-s",
      "Warm Context S during refresh [msg-steer-ag-r5-p1-2b-s]",
    );
    warmRefreshGate.resolve();
    await flushIO(6);

    // ZERO runs killed in Round 1!
    expect(hB.finishedRuns).toEqual([]);
    expect(
      hB.logs.some(
        (entry) =>
          entry.event === "activation.inline_snapshot_retry_deferred" &&
          entry.fields.reason === "boundary_unknown",
      ),
    ).toBe(true);

    // Re-authenticate before the 1s backoff timer fires -> B, C, and S ALL
    // execute exact-once!
    await hB.sendDiagnostics(
      makeDiagnostics({ codexReady: true, antigravityStatus: "ready" }),
    );
    await waitUntil(
      () =>
        hB.finishedRuns.some((r) => r.runId === "run-ag-r5-p1-2b-b") &&
        hB.finishedRuns.some((r) => r.runId === "run-ag-r5-p1-2b-c") &&
        hB.finishedRuns.some((r) =>
          r.promptText.includes("msg-steer-ag-r5-p1-2b-s"),
        ),
      "warm-context B, C, and S all succeed after re-auth",
    );
    expect(hB.runStatusCounts()).toEqual({
      queued: 0,
      running: 0,
      succeeded: 3,
      failed: 0,
      canceled: 0,
    });
  });

  it("Round 5 P2-1: already-ready Codex model_not_offered recovers from single retryable 503 snapshot error via bounded backoff timer and settles both B and lost-wake C without stranding", async () => {
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "Date", "performance"],
    });
    const codexRef = refOf("agent-codex-r5-p2-1", "room-codex-r5-p2-1");
    const codexKey = encodeExecutionContextRef(codexRef);
    let injectSingle503ForB = false;
    let injectedSingle503 = false;

    const h = await createIsolatedHarness(
      [
        {
          agentId: "agent-codex-r5-p2-1",
          roomId: "room-codex-r5-p2-1",
          runtimeType: "codex",
          model: "codex-unoffered-r5-p2-1",
          initialResidency: "suspended",
        },
      ],
      {
        onGetWorkState: async (contextKey, execute) => {
          if (
            contextKey === codexKey &&
            injectSingle503ForB &&
            !injectedSingle503
          ) {
            injectedSingle503 = true;
            throw new TeamHubRuntimeStateError(
              503,
              "single transient 503 during B inline snapshot",
              "UNAVAILABLE",
              true,
            );
          }
          return execute();
        },
      },
    );
    cleanups.push(h.cleanup);

    await h.application.startRuntimeState();
    await h.application.agentManager.restore();

    if (!(h.application.agentManager instanceof ExecutorRegistry)) {
      throw new Error("Expected ExecutorRegistry instance");
    }
    const registry = h.application.agentManager;

    // A fails cleanly with model_not_offered on already-ready Codex.
    h.enqueueRun(
      codexKey,
      "run-codex-r5-p2-1-a",
      "msg-run-codex-r5-p2-1-a",
      "Run A model mismatch [msg-run-codex-r5-p2-1-a]",
    );
    h.application.runWakes!.wake(codexKey, "queued");
    await waitUntil(
      () => h.finishedRuns.some((r) => r.runId === "run-codex-r5-p2-1-a"),
      "Run A failed cleanly with model_not_offered",
    );

    // B arrives on warm active Context; arm single retryable 503 for B's
    // snapshot read, and enqueue C with a LOST wake (no wake event).
    injectSingle503ForB = true;
    h.enqueueRun(
      codexKey,
      "run-codex-r5-p2-1-b",
      "msg-run-codex-r5-p2-1-b",
      "Run B hitting single 503 [msg-run-codex-r5-p2-1-b]",
    );
    h.application.runWakes!.wake(codexKey, "queued");
    h.enqueueRun(
      codexKey,
      "run-codex-r5-p2-1-c",
      "msg-run-codex-r5-p2-1-c",
      "Run C with lost wake [msg-run-codex-r5-p2-1-c]",
    );

    // Bounded backoff retries settle BOTH B and lost-wake C within seconds
    // (NOT stranding for 1 hour with 82 scans and await_recovery.attempts=0!).
    for (let elapsed = 0; elapsed < 10_000; elapsed += 1_000) {
      await vi.advanceTimersByTimeAsync(1_000);
      await flushIO(4);
    }
    await waitUntil(
      () =>
        h.finishedRuns.some((r) => r.runId === "run-codex-r5-p2-1-b") &&
        h.finishedRuns.some((r) => r.runId === "run-codex-r5-p2-1-c"),
      "both B and lost-wake C settled via bounded backoff retries",
    );

    expect(injectedSingle503).toBe(true);
    expect(registry.inspectPendingClaimReconcile(codexRef)).toBeNull();
    expect(h.runStatusCounts()).toEqual({
      queued: 0,
      running: 0,
      succeeded: 0,
      failed: 3,
      canceled: 0,
    });
    for (const runId of [
      "run-codex-r5-p2-1-a",
      "run-codex-r5-p2-1-b",
      "run-codex-r5-p2-1-c",
    ]) {
      expect(
        h.finishedRuns.find((r) => r.runId === runId)?.terminal,
      ).toMatchObject({
        type: "failed",
        failure: { code: "model_not_offered" },
      });
    }
  });

  it("Round 5 P2-2: exhaustion pre-suspend GET observing newer B aborts suspended CAS via maxInputSequence so sole ready executes B without manual wake", async () => {
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "Date", "performance"],
    });
    const agRef = refOf("agent-ag-r5-p2-2", "room-ag-r5-p2-2");
    const agKey = encodeExecutionContextRef(agRef);
    let runAExhausted = false;
    let interceptedPreSuspendGet = false;
    const preSuspendGetBlocked = deferredSignal();
    const preSuspendGetGate = deferredSignal();

    const h = await createIsolatedHarness(
      [
        {
          agentId: "agent-ag-r5-p2-2",
          roomId: "room-ag-r5-p2-2",
          runtimeType: "antigravity",
          model: ANTIGRAVITY_MODEL,
          initialResidency: "active",
          queuedRunId: "run-ag-r5-p2-2-a",
        },
      ],
      {
        initialAntigravityStatus: "error",
        onFinishRun: async (body, execute) => {
          const res = await execute();
          if (
            body.run_id === "run-ag-r5-p2-2-a" &&
            body.terminal.type === "failed"
          ) {
            runAExhausted = true;
          }
          return res;
        },
        onGetContext: async (contextKey, execute) => {
          if (
            contextKey === agKey &&
            runAExhausted &&
            !interceptedPreSuspendGet
          ) {
            interceptedPreSuspendGet = true;
            preSuspendGetBlocked.resolve();
            await preSuspendGetGate.promise;
          }
          return execute();
        },
      },
    );
    cleanups.push(h.cleanup);

    await h.application.startRuntimeState();
    await h.application.agentManager.restore();

    for (let elapsed = 0; elapsed < 750_000; elapsed += 30_000) {
      await vi.advanceTimersByTimeAsync(30_000);
      await h.sendHeartbeat();
    }
    await preSuspendGetBlocked.promise;

    // While pre-suspend GET is blocked, B commits in TeamHub with active
    // residency and a delayed wake (no wake delivered yet!).
    h.enqueueRun(
      agKey,
      "run-ag-r5-p2-2-b",
      "msg-run-ag-r5-p2-2-b",
      "New B during pre-suspend GET [msg-run-ag-r5-p2-2-b]",
      { activateContext: true },
    );
    const revBeforeSuspendAttempt = h.storedContexts.get(agKey)!.state_revision;

    // Unblock pre-suspend GET -> setTargetResidency("suspended") MUST see
    // next_input_sequence=2 > maxInputSequence=1 and abort WITHOUT sending
    // POST /residency suspended!
    preSuspendGetGate.resolve();
    await flushIO(10);

    expect(
      h.residencyWrites.filter(
        (w) => w.contextKey === agKey && w.targetResidency === "suspended",
      ),
    ).toEqual([]);
    expect(h.storedContexts.get(agKey)?.target_residency).toBe("active");
    expect(h.storedContexts.get(agKey)?.state_revision).toBe(
      revBeforeSuspendAttempt,
    );

    // Deliver the SOLE ready event (ZERO manual wake for B!) -> B executes
    // exact-once immediately!
    await h.sendDiagnostics(
      makeDiagnostics({ codexReady: true, antigravityStatus: "ready" }),
    );
    await waitUntil(
      () => h.finishedRuns.some((r) => r.runId === "run-ag-r5-p2-2-b"),
      "B executed exact-once on sole ready without manual wake",
    );
    expect(h.runStatusCounts()).toEqual({
      queued: 0,
      running: 0,
      succeeded: 1,
      failed: 1,
      canceled: 0,
    });
    expect(
      h.operationStarts.filter((op) => op.runId === "run-ag-r5-p2-2-b"),
    ).toHaveLength(1);
  });

  it("Round 5 P2-3: post-reconcile getContext honors closeAbort.signal so registry.close() returns immediately without 12s hang", async () => {
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "Date", "performance"],
    });
    const agRef = refOf("agent-ag-r5-p2-3", "room-ag-r5-p2-3");
    const agKey = encodeExecutionContextRef(agRef);
    let claimCalls = 0;
    let requeuedAfterReady = false;
    let postReconcileGetAborted = false;
    const postReconcileGetBlocked = deferredSignal();

    const h = await createIsolatedHarness(
      [
        {
          agentId: "agent-ag-r5-p2-3",
          roomId: "room-ag-r5-p2-3",
          runtimeType: "antigravity",
          model: ANTIGRAVITY_MODEL,
          initialResidency: "active",
          queuedRunId: "run-ag-r5-p2-3-a",
        },
      ],
      {
        initialAntigravityStatus: "error",
        onClaimRun: async (body, execute) => {
          if (body.context_key === agKey) {
            claimCalls += 1;
            if (claimCalls === 1) {
              await execute();
              throw new TeamHubRuntimeStateError(
                null,
                "lost claim ack",
                undefined,
                true,
              );
            }
          }
          return execute();
        },
        onRequeueRun: async (body, execute) => {
          const res = await execute();
          if (body.run_id === "run-ag-r5-p2-3-a") {
            requeuedAfterReady = true;
          }
          return res;
        },
        onGetContext: async (contextKey, execute, signal) => {
          if (contextKey === agKey && requeuedAfterReady) {
            requeuedAfterReady = false;
            postReconcileGetBlocked.resolve();
            return new Promise((_resolve, reject) => {
              const onAbort = () => {
                postReconcileGetAborted = true;
                reject(
                  new TeamHubRuntimeStateError(
                    null,
                    "aborted post-reconcile getContext",
                    undefined,
                    true,
                  ),
                );
              };
              if (signal?.aborted) {
                onAbort();
                return;
              }
              signal?.addEventListener("abort", onAbort, { once: true });
            });
          }
          return execute();
        },
      },
    );
    cleanups.push(h.cleanup);

    await h.application.startRuntimeState();
    await h.application.agentManager.restore();

    for (let elapsed = 0; elapsed < 750_000; elapsed += 30_000) {
      await vi.advanceTimersByTimeAsync(30_000);
      await h.sendHeartbeat();
    }
    await waitUntil(
      () => claimCalls === 1,
      "initial lost-ack claim committed on TeamHub",
    );

    // Deliver ready -> reconcile reclaims & requeues A, then blocks inside
    // post-reconcile this.#contextStore.get(ref, signal)!
    await h.sendDiagnostics(
      makeDiagnostics({ codexReady: true, antigravityStatus: "ready" }),
    );
    await postReconcileGetBlocked.promise;

    // registry.close() must abort post-reconcile getContext immediately with
    // ZERO timer advance!
    await h.application.agentManager.close();
    expect(postReconcileGetAborted).toBe(true);
  });

  // ---------------------------------------------------------------------------
  // Round 6 regressions (3 P1 + 4 P2) under 100% real TeamHub ordinary-Inbox SQL
  // ---------------------------------------------------------------------------

  it("Round 6 P1-1: propagates pre-CAS attemptObservation across needsPersistActive (queued_input scan, startContext, resumeContext) so queued or steered B arriving during blocked active CAS is never killed", async () => {
    const entryModes = ["queued_input_scan", "start", "resume"] as const;
    const arrivalKinds = ["queued", "steered"] as const;

    for (const entryMode of entryModes) {
      for (const arrivalKind of arrivalKinds) {
        vi.useFakeTimers({
          toFake: ["setTimeout", "clearTimeout", "Date", "performance"],
        });
        const suffix = `r6-p1-1-${entryMode}-${arrivalKind}`;
        const agRef = refOf(`agent-ag-${suffix}`, `room-ag-${suffix}`);
        const agKey = encodeExecutionContextRef(agRef);
        let interceptActiveCas = false;
        let interceptedCas = false;
        let reauthedOnFirstFail = false;
        const casBlocked = deferredSignal();
        const casGate = deferredSignal();

        const h = await createIsolatedHarness(
          [
            {
              agentId: `agent-ag-${suffix}`,
              roomId: `room-ag-${suffix}`,
              runtimeType: "antigravity",
              model: ANTIGRAVITY_MODEL,
              initialResidency: "suspended",
              queuedRunId: `run-a-${suffix}`,
            },
          ],
          {
            initialAntigravityStatus: "ready",
            onSetContextResidency: async (body, execute) => {
              if (
                body.context_key === agKey &&
                body.target_residency === "active" &&
                interceptActiveCas &&
                !interceptedCas
              ) {
                interceptedCas = true;
                casBlocked.resolve();
                await casGate.promise;
              }
              return execute();
            },
          },
        );
        cleanups.push(async () => {
          casGate.resolve();
          await h.cleanup();
        });

        // Ordinary Inbox pre-restart queued Run does NOT advance context
        // next_input_sequence until claim.
        expect(h.storedContexts.get(agKey)?.next_input_sequence).toBe("0");

        // Bind & materialize the suspended Context without activating it yet.
        await h.application.agentManager.restore();
        await h.application.refreshRuntimeContext(agKey);
        await flushIO(6);
        expect(h.storedContexts.get(agKey)?.target_residency).toBe("suspended");

        // Trigger the chosen entry path and block its active CAS write.
        interceptActiveCas = true;
        let entryPromise: Promise<void> | undefined;
        if (entryMode === "queued_input_scan") {
          // Advance past 30s waiting-Run scan threshold so scan wakes suspended Context.
          await vi.advanceTimersByTimeAsync(31_000);
          entryPromise = h.application.runWakes!.scanNow();
        } else if (entryMode === "start") {
          entryPromise = h.application.agentManager
            .startContext(agRef)
            .catch(() => undefined);
        } else {
          entryPromise = h.application.agentManager
            .resumeContext(agRef)
            .catch(() => undefined);
        }
        await casBlocked.promise;

        // While active CAS is blocked: submit ordinary Inbox B + normal wake,
        // and switch Antigravity diagnostics to authentication_required.
        if (arrivalKind === "queued") {
          h.enqueueRun(
            agKey,
            `run-b-${suffix}`,
            `msg-b-${suffix}`,
            `Concurrent queued B during ${entryMode} CAS [msg-b-${suffix}]`,
          );
          h.application.runWakes!.wake(agKey, "queued");
        } else {
          h.addCurrentEpochSteer(
            agKey,
            `steer-b-${suffix}`,
            `msg-b-${suffix}`,
            `Concurrent steered B during ${entryMode} CAS [msg-b-${suffix}]`,
          );
          h.application.runWakes!.wake(agKey, "steered");
        }
        await h.sendDiagnostics(
          makeDiagnostics({
            codexReady: true,
            antigravityStatus: "authentication_required",
          }),
        );
        await flushIO(4);

        // Re-authenticate right at the first activation.failed (before B's
        // queued activation runs) and capture finishedRuns at that exact moment!
        let failedOnFirstActivation = -1;
        const origPush = h.logs.push.bind(h.logs);
        h.logs.push = (...items) => {
          const len = origPush(...items);
          for (const entry of items) {
            if (
              !reauthedOnFirstFail &&
              entry.event === "activation.failed" &&
              entry.fields.agentId === `agent-ag-${suffix}`
            ) {
              reauthedOnFirstFail = true;
              failedOnFirstActivation = h.finishedRuns.filter((r) =>
                r.promptText.includes(`msg-b-${suffix}`),
              ).length;
              void h.sendDiagnostics(
                makeDiagnostics({
                  codexReady: true,
                  antigravityStatus: "ready",
                }),
              );
            }
          }
          return len;
        };

        // Release active CAS -> inline auth sweep must observe B's arrival via
        // pre-CAS attemptObservation and abort without killing B!
        casGate.resolve();
        await entryPromise;
        await waitUntil(
          () => reauthedOnFirstFail,
          `${suffix}: first activation.failed observed and re-authenticated`,
        );
        expect(failedOnFirstActivation).toBe(0);

        await waitUntil(
          () =>
            h.finishedRuns.some((r) =>
              r.promptText.includes(`msg-b-${suffix}`),
            ),
          `${suffix}: B executed and succeeded after re-auth`,
        );
        await flushIO(4);

        const bFinished = h.finishedRuns.filter((r) =>
          r.promptText.includes(`msg-b-${suffix}`),
        );
        expect(bFinished).toHaveLength(1);
        expect(bFinished[0]?.terminal.type).toBe("succeeded");
        expect(
          h.operationStarts.filter((op) =>
            op.deliveredText.includes(`msg-b-${suffix}`),
          ),
        ).toHaveLength(1);
        expect(h.runStatusCounts().failed).toBe(0);

        await h.cleanup();
        cleanups.pop();
        vi.useRealTimers();
      }
    }
  });

  it("Round 6 P1-2: settles ordinary Inbox steer S(seq=2) arriving during finish(A) when context.next_input_sequence remains 1 without residency write storm (auth_required) or 2440s stall (continuous error)", async () => {
    // Subcase A: authentication_required settles S(seq=2) cleanly without 61 residency writes in 60s.
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "Date", "performance"],
    });
    const agRefA = refOf("agent-ag-r6-p1-2a", "room-ag-r6-p1-2a");
    const agKeyA = encodeExecutionContextRef(agRefA);
    const finishABlocked = deferredSignal();
    const finishAGate = deferredSignal();
    let interceptedFinishA = false;

    const hA = await createIsolatedHarness(
      [
        {
          agentId: "agent-ag-r6-p1-2a",
          roomId: "room-ag-r6-p1-2a",
          runtimeType: "antigravity",
          model: ANTIGRAVITY_MODEL,
          initialResidency: "active",
          queuedRunId: "run-r6-p1-2a-a",
        },
      ],
      {
        initialAntigravityStatus: "ready",
        onFinishRun: async (body, execute) => {
          if (body.run_id === "run-r6-p1-2a-a" && !interceptedFinishA) {
            interceptedFinishA = true;
            finishABlocked.resolve();
            await finishAGate.promise;
          }
          return execute();
        },
      },
    );
    cleanups.push(async () => {
      finishAGate.resolve();
      await hA.cleanup();
    });

    await hA.application.startRuntimeState();
    await hA.application.agentManager.restore();
    await finishABlocked.promise;

    // Claiming Run A advanced context.next_input_sequence to "1".
    expect(hA.storedContexts.get(agKeyA)?.next_input_sequence).toBe("1");

    // While finish(A) is in flight, ordinary Inbox inserts steer S (seq=2)
    // WITHOUT advancing context.next_input_sequence (stays "1"!).
    const sSeqA = hA.addCurrentEpochSteer(
      agKeyA,
      "steer-r6-p1-2a-s",
      "msg-steer-r6-p1-2a-s",
      "Ordinary Inbox steer S during finish(A) [msg-steer-r6-p1-2a-s]",
    );
    expect(sSeqA).toBe("2");
    expect(hA.storedContexts.get(agKeyA)?.next_input_sequence).toBe("1");
    hA.application.runWakes!.wake(agKeyA, "steered");

    // Trigger a clean rebind while finish(A) is in flight so A's RunLoop stops
    // immediately after finish(A) without claiming S; switch Antigravity to
    // authentication_required and release finish(A) so S(seq=2) must be
    // settled while context.next_input_sequence is still "1"!
    await hA.sendDiagnostics(
      makeDiagnostics({
        codexReady: true,
        antigravityStatus: "authentication_required",
      }),
    );
    hA.rebindMembershipEpoch(agKeyA, "membership-r6-p1-2a-after-a");
    const refreshPromiseA = hA.application.refreshRuntimeContext(agKeyA);
    await flushIO(4);
    const residencyWritesBefore = hA.residencyWrites.filter(
      (w) => w.contextKey === agKeyA,
    ).length;
    expect(hA.storedContexts.get(agKeyA)?.next_input_sequence).toBe("1");
    finishAGate.resolve();
    await refreshPromiseA;
    await waitUntil(
      () => hA.finishedRuns.some((r) => r.runId === "run-r6-p1-2a-a"),
      "Run A completed cleanly",
    );

    // Advance 60s: S MUST settle cleanly as authentication_required with ZERO
    // 61-write residency storm!
    for (let elapsed = 0; elapsed < 60_000; elapsed += 2_000) {
      await vi.advanceTimersByTimeAsync(2_000);
      await flushIO(4);
    }
    const sFinishedA = hA.finishedRuns.find((r) =>
      r.promptText.includes("msg-steer-r6-p1-2a-s"),
    );
    expect(sFinishedA?.terminal).toMatchObject({
      type: "failed",
      failure: { code: "authentication_required" },
    });
    const residencyWritesDuring60s =
      hA.residencyWrites.filter((w) => w.contextKey === agKeyA).length -
      residencyWritesBefore;
    expect(residencyWritesDuring60s).toBeLessThanOrEqual(4);
    await hA.cleanup();
    cleanups.pop();
    vi.useRealTimers();

    // Subcase B: continuous error settles ordinary Inbox steer S(seq=2) on its
    // first bounded exhaustion (well below the old 2440s stall!) and suspends
    // with zero waiting keys!
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "Date", "performance"],
    });
    const agRefB = refOf("agent-ag-r6-p1-2b", "room-ag-r6-p1-2b");
    const agKeyB = encodeExecutionContextRef(agRefB);
    const finishBBlocked = deferredSignal();
    const finishBGate = deferredSignal();
    let interceptedFinishB = false;

    const hB = await createIsolatedHarness(
      [
        {
          agentId: "agent-ag-r6-p1-2b",
          roomId: "room-ag-r6-p1-2b",
          runtimeType: "antigravity",
          model: ANTIGRAVITY_MODEL,
          initialResidency: "active",
          queuedRunId: "run-r6-p1-2b-a",
        },
      ],
      {
        initialAntigravityStatus: "ready",
        onFinishRun: async (body, execute) => {
          if (body.run_id === "run-r6-p1-2b-a" && !interceptedFinishB) {
            interceptedFinishB = true;
            finishBBlocked.resolve();
            await finishBGate.promise;
          }
          return execute();
        },
      },
    );
    cleanups.push(async () => {
      finishBGate.resolve();
      await hB.cleanup();
    });

    await hB.application.startRuntimeState();
    await hB.application.agentManager.restore();
    await finishBBlocked.promise;
    expect(hB.storedContexts.get(agKeyB)?.next_input_sequence).toBe("1");

    const sSeqB = hB.addCurrentEpochSteer(
      agKeyB,
      "steer-r6-p1-2b-s",
      "msg-steer-r6-p1-2b-s",
      "Ordinary Inbox steer S under continuous error [msg-steer-r6-p1-2b-s]",
    );
    expect(sSeqB).toBe("2");
    expect(hB.storedContexts.get(agKeyB)?.next_input_sequence).toBe("1");
    hB.application.runWakes!.wake(agKeyB, "steered");
    await hB.sendDiagnostics(
      makeDiagnostics({ codexReady: true, antigravityStatus: "error" }),
    );
    hB.rebindMembershipEpoch(agKeyB, "membership-r6-p1-2b-after-a");
    const refreshPromiseB = hB.application.refreshRuntimeContext(agKeyB);
    await flushIO(4);
    expect(hB.storedContexts.get(agKeyB)?.next_input_sequence).toBe("1");
    finishBGate.resolve();
    await refreshPromiseB;
    await waitUntil(
      () => hB.finishedRuns.some((r) => r.runId === "run-r6-p1-2b-a"),
      "Run A completed before continuous error",
    );
    expect(hB.storedContexts.get(agKeyB)?.next_input_sequence).toBe("1");

    // Advance through the 5 bounded retries after unbind (1+60+120+240+300+300
    // = 1021s, well below the old 2440s infinite stall): S MUST settle
    // deterministically as computer_unavailable and Context must suspend!
    for (let elapsed = 0; elapsed < 1_050_000; elapsed += 30_000) {
      await vi.advanceTimersByTimeAsync(30_000);
      await hB.sendHeartbeat();
      await flushIO(4);
    }
    const sFinishedB = hB.finishedRuns.find((r) =>
      r.promptText.includes("msg-steer-r6-p1-2b-s"),
    );
    expect(sFinishedB?.terminal).toMatchObject({
      type: "failed",
      failure: { code: "computer_unavailable" },
    });
    expect(hB.storedContexts.get(agKeyB)?.target_residency).toBe("suspended");
    expect(hB.waitingKeys()).toEqual([]);
  });

  it("Round 6 P1-3: continuous 240s ordinary queued traffic never resets exhausted admission budget back to 1 or starves earliest Run A across T=750..3000s", async () => {
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "Date", "performance"],
    });
    const agRef = refOf("agent-ag-r6-p1-3", "room-ag-r6-p1-3");
    const agKey = encodeExecutionContextRef(agRef);
    const h = await createIsolatedHarness(
      [
        {
          agentId: "agent-ag-r6-p1-3",
          roomId: "room-ag-r6-p1-3",
          runtimeType: "antigravity",
          model: ANTIGRAVITY_MODEL,
          initialResidency: "active",
          queuedRunId: "run-r6-p1-3-earliest-a",
        },
      ],
      {
        initialAntigravityStatus: "error",
      },
    );
    cleanups.push(h.cleanup);

    await h.application.startRuntimeState();
    await h.application.agentManager.restore();

    // Advance to T=750s while injecting a brand-new ordinary Inbox queued Run
    // + wake every 240s (T=240s, T=480s, T=720s), plus an extra wake at
    // T=750.5s right in the middle of the 1s exhausted_resnapshot window!
    let nextTrafficAt = 240_000;
    let trafficIndex = 0;
    for (let elapsed = 0; elapsed < 750_000; elapsed += 10_000) {
      await vi.advanceTimersByTimeAsync(10_000);
      const nowElapsed = elapsed + 10_000;
      if (nowElapsed % 30_000 === 0) {
        await h.sendHeartbeat();
      }
      if (nowElapsed === nextTrafficAt) {
        trafficIndex += 1;
        nextTrafficAt += 240_000;
        const runId = `run-r6-p1-3-traffic-${trafficIndex}`;
        h.enqueueRun(
          agKey,
          runId,
          `msg-${runId}`,
          `Periodic traffic at ${nowElapsed / 1000}s [msg-${runId}]`,
        );
        h.application.runWakes!.wake(agKey, "queued");
      }
      await flushIO(4);
    }
    // Inject another queued wake 500ms into the exhausted_resnapshot window:
    // it must NOT cancel exhausted_resnapshot or reset the 750s budget!
    await vi.advanceTimersByTimeAsync(500);
    trafficIndex += 1;
    h.enqueueRun(
      agKey,
      `run-r6-p1-3-traffic-${trafficIndex}`,
      `msg-run-r6-p1-3-traffic-${trafficIndex}`,
      `Mid-resnapshot traffic at 750.5s [msg-run-r6-p1-3-traffic-${trafficIndex}]`,
    );
    h.application.runWakes!.wake(agKey, "queued");
    await flushIO(4);
    await vi.advanceTimersByTimeAsync(9_500);
    await flushIO(4);

    // Earliest Run A MUST reach deterministic computer_unavailable terminal
    // right after T=750s (T=751s via bounded exhausted_resnapshot), NEVER
    // starved across T=750/1500/2250/3000!
    const failedA = h.finishedRuns.find(
      (r) => r.runId === "run-r6-p1-3-earliest-a",
    );
    expect(failedA?.terminal).toMatchObject({
      type: "failed",
      failure: { code: "computer_unavailable" },
    });
    // Newer periodic runs (from T=240s, T=480s, T=720s, T=750.5s) were NOT
    // prematurely killed inside A's sweep and still execute exact-once upon recovery!
    for (let i = 1; i <= 4; i += 1) {
      expect(h.runs.get(`run-r6-p1-3-traffic-${i}`)?.status).toBe("queued");
    }

    await h.sendDiagnostics(
      makeDiagnostics({ codexReady: true, antigravityStatus: "ready" }),
    );
    await waitUntil(
      () =>
        [1, 2, 3, 4].every((i) =>
          h.finishedRuns.some(
            (r) =>
              r.runId === `run-r6-p1-3-traffic-${i}` &&
              r.terminal.type === "succeeded",
          ),
        ),
      "all 4 newer traffic Runs succeed after recovery",
    );
    expect(h.runStatusCounts()).toEqual({
      queued: 0,
      running: 0,
      succeeded: 4,
      failed: 1,
      canceled: 0,
    });
  });

  it("Round 6 P2-1: bidirectional Dekker work-state barrier prevents ordinary Inbox B (no sequence/revision advance, lost wake) from stranding under suspended across T=750s pre-suspend GET, T=750s in-flight POST suspended, and MCP T=63s suspend GET", async () => {
    // Subcase A: T=750s exhaustion pre-suspend GET blocked -> ordinary Inbox B
    // arrives with lost wake -> beforeWrite aborts POST suspended (0 suspended
    // writes) -> sole ready executes B exact-once!
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "Date", "performance"],
    });
    const agRefA = refOf("agent-ag-r6-p2-1a", "room-ag-r6-p2-1a");
    const agKeyA = encodeExecutionContextRef(agRefA);
    let runAExhaustedA = false;
    let interceptedGetA = false;
    const preGetBlockedA = deferredSignal();
    const preGetGateA = deferredSignal();

    const hA = await createIsolatedHarness(
      [
        {
          agentId: "agent-ag-r6-p2-1a",
          roomId: "room-ag-r6-p2-1a",
          runtimeType: "antigravity",
          model: ANTIGRAVITY_MODEL,
          initialResidency: "active",
          queuedRunId: "run-r6-p2-1a-a",
        },
      ],
      {
        initialAntigravityStatus: "error",
        onFinishRun: async (body, execute) => {
          const res = await execute();
          if (
            body.run_id === "run-r6-p2-1a-a" &&
            body.terminal.type === "failed"
          ) {
            runAExhaustedA = true;
          }
          return res;
        },
        onGetContext: async (contextKey, execute) => {
          if (contextKey === agKeyA && runAExhaustedA && !interceptedGetA) {
            interceptedGetA = true;
            preGetBlockedA.resolve();
            await preGetGateA.promise;
          }
          return execute();
        },
      },
    );
    cleanups.push(async () => {
      preGetGateA.resolve();
      await hA.cleanup();
    });

    await hA.application.startRuntimeState();
    await hA.application.agentManager.restore();
    for (let elapsed = 0; elapsed < 750_000; elapsed += 30_000) {
      await vi.advanceTimersByTimeAsync(30_000);
      await hA.sendHeartbeat();
    }
    await preGetBlockedA.promise;

    const seqBeforeB = hA.storedContexts.get(agKeyA)!.next_input_sequence;
    const revBeforeB = hA.storedContexts.get(agKeyA)!.state_revision;
    // Ordinary Inbox B commits with LOST wake (neither sequence nor revision advances!).
    hA.enqueueRun(
      agKeyA,
      "run-r6-p2-1a-b",
      "msg-run-r6-p2-1a-b",
      "Ordinary Inbox B during pre-suspend GET [msg-run-r6-p2-1a-b]",
    );
    expect(hA.storedContexts.get(agKeyA)!.next_input_sequence).toBe(seqBeforeB);
    expect(hA.storedContexts.get(agKeyA)!.state_revision).toBe(revBeforeB);

    preGetGateA.resolve();
    await flushIO(10);

    // Pre-write getWorkState barrier aborted POST suspended completely!
    expect(
      hA.residencyWrites.filter(
        (w) => w.contextKey === agKeyA && w.targetResidency === "suspended",
      ),
    ).toEqual([]);
    expect(hA.storedContexts.get(agKeyA)?.target_residency).toBe("active");

    // Sole ready (ZERO manual wake!) executes B exact-once!
    await hA.sendDiagnostics(
      makeDiagnostics({ codexReady: true, antigravityStatus: "ready" }),
    );
    await waitUntil(
      () => hA.finishedRuns.some((r) => r.runId === "run-r6-p2-1a-b"),
      "Subcase A: ordinary Inbox B executed exact-once on sole ready",
    );
    expect(hA.runStatusCounts()).toEqual({
      queued: 0,
      running: 0,
      succeeded: 1,
      failed: 1,
      canceled: 0,
    });
    await hA.cleanup();
    cleanups.pop();
    vi.useRealTimers();

    // Subcase B: ordinary Inbox B arrives concurrently IN FLIGHT during POST
    // suspended (after pre-write getWorkState passed!) -> Dekker post-write
    // barrier restores `active` and sole ready executes B exact-once!
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "Date", "performance"],
    });
    const agRefB = refOf("agent-ag-r6-p2-1b", "room-ag-r6-p2-1b");
    const agKeyB = encodeExecutionContextRef(agRefB);
    let injectedDuringSuspendPost = false;

    const hB = await createIsolatedHarness(
      [
        {
          agentId: "agent-ag-r6-p2-1b",
          roomId: "room-ag-r6-p2-1b",
          runtimeType: "antigravity",
          model: ANTIGRAVITY_MODEL,
          initialResidency: "active",
          queuedRunId: "run-r6-p2-1b-a",
        },
      ],
      {
        initialAntigravityStatus: "error",
        onSetContextResidency: async (body, execute) => {
          const res = await execute();
          if (
            body.context_key === agKeyB &&
            body.target_residency === "suspended" &&
            !injectedDuringSuspendPost
          ) {
            injectedDuringSuspendPost = true;
            // Ordinary Inbox B commits concurrently with POST suspended, lost wake!
            hB.enqueueRun(
              agKeyB,
              "run-r6-p2-1b-b",
              "msg-run-r6-p2-1b-b",
              "Ordinary Inbox B during in-flight POST suspended [msg-run-r6-p2-1b-b]",
            );
          }
          return res;
        },
      },
    );
    cleanups.push(hB.cleanup);

    await hB.application.startRuntimeState();
    await hB.application.agentManager.restore();
    for (let elapsed = 0; elapsed < 750_000; elapsed += 30_000) {
      await vi.advanceTimersByTimeAsync(30_000);
      await hB.sendHeartbeat();
    }
    await waitUntil(
      () => injectedDuringSuspendPost,
      "POST suspended committed while ordinary Inbox B arrived in flight",
    );
    await waitUntil(
      () => hB.storedContexts.get(agKeyB)?.target_residency === "active",
      "Dekker post-write barrier restored active residency immediately",
    );

    await hB.sendDiagnostics(
      makeDiagnostics({ codexReady: true, antigravityStatus: "ready" }),
    );
    await waitUntil(
      () => hB.finishedRuns.some((r) => r.runId === "run-r6-p2-1b-b"),
      "Subcase B: ordinary Inbox B executed exact-once on sole ready after Dekker recovery",
    );
    expect(hB.runStatusCounts()).toEqual({
      queued: 0,
      running: 0,
      succeeded: 1,
      failed: 1,
      canceled: 0,
    });
    await hB.cleanup();
    cleanups.pop();
    vi.useRealTimers();

    // Subcase C: MCP T=63s exhaustion pre-suspend GET blocked -> ordinary
    // Inbox B arrives with lost wake -> beforeWrite aborts POST suspended and
    // B executes exact-once once MCP recovers!
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "Date", "performance"],
    });
    const agRefC = refOf("agent-ag-r6-p2-1c", "room-ag-r6-p2-1c");
    const agKeyC = encodeExecutionContextRef(agRefC);
    let mcpFailing = true;
    let mcpCallsC = 0;
    let interceptedMcpSuspendGet = false;
    const mcpSuspendGetBlocked = deferredSignal();
    const mcpSuspendGetGate = deferredSignal();

    const hC = await createIsolatedHarness(
      [
        {
          agentId: "agent-ag-r6-p2-1c",
          roomId: "room-ag-r6-p2-1c",
          runtimeType: "antigravity",
          model: ANTIGRAVITY_MODEL,
          initialResidency: "active",
        },
      ],
      {
        initialAntigravityStatus: "ready",
        mcpContextResolver: {
          resolve: async () => {
            mcpCallsC += 1;
            if (mcpFailing) {
              throw new TeamHubMcpContextResolverError("resolver_unavailable");
            }
            return {};
          },
        },
        onGetContext: async (contextKey, execute) => {
          if (
            contextKey === agKeyC &&
            mcpCallsC >= 7 &&
            !interceptedMcpSuspendGet
          ) {
            interceptedMcpSuspendGet = true;
            mcpSuspendGetBlocked.resolve();
            await mcpSuspendGetGate.promise;
          }
          return execute();
        },
      },
    );
    cleanups.push(async () => {
      mcpSuspendGetGate.resolve();
      await hC.cleanup();
    });

    await hC.application.startRuntimeState();
    await hC.application.agentManager.restore();
    // Ensure the active Context is bound so it runs the 7-attempt (T=63s) MCP backoff.
    await hC.application.agentManager.ensureBinding(agRefC);
    await vi.advanceTimersByTimeAsync(64_000);
    await mcpSuspendGetBlocked.promise;

    // Ordinary Inbox B commits during T=63s MCP exhaustion suspend GET with
    // lost wake (no revision or sequence change).
    hC.enqueueRun(
      agKeyC,
      "run-r6-p2-1c-b",
      "msg-run-r6-p2-1c-b",
      "Ordinary Inbox B during MCP T=63s suspend GET [msg-run-r6-p2-1c-b]",
    );
    mcpFailing = false;
    mcpSuspendGetGate.resolve();
    await flushIO(10);

    // Pre-write barrier prevented writing `suspended` over B!
    expect(
      hC.residencyWrites.filter(
        (w) => w.contextKey === agKeyC && w.targetResidency === "suspended",
      ),
    ).toEqual([]);
    expect(hC.storedContexts.get(agKeyC)?.target_residency).toBe("active");

    await vi.advanceTimersByTimeAsync(2_000);
    await waitUntil(
      () => hC.finishedRuns.some((r) => r.runId === "run-r6-p2-1c-b"),
      "Subcase C: ordinary Inbox B executed exact-once after MCP recovery",
    );
    expect(hC.runStatusCounts()).toEqual({
      queued: 0,
      running: 0,
      succeeded: 1,
      failed: 0,
      canceled: 0,
    });
  });

  it("Round 6 P2-2: closeAbort.signal cancels T=30s second persistence GET, T=30s active POST, and T=63s MCP suspend GET immediately without 12s hang or post-close active writes", async () => {
    // Subcase A: T=30s second GET inside persistTargetResidency("active")
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "Date", "performance"],
    });
    const agRefA = refOf("agent-ag-r6-p2-2a", "room-ag-r6-p2-2a");
    const agKeyA = encodeExecutionContextRef(agRefA);
    let restoreStartA = 0;
    let t30GetCountA = 0;
    const secondGetBlockedA = deferredSignal();
    const secondGetGateA = deferredSignal();

    const hA = await createIsolatedHarness(
      [
        {
          agentId: "agent-ag-r6-p2-2a",
          roomId: "room-ag-r6-p2-2a",
          runtimeType: "antigravity",
          model: ANTIGRAVITY_MODEL,
          initialResidency: "active",
          queuedRunId: "run-r6-p2-2a",
        },
      ],
      {
        initialAntigravityStatus: "error",
        onGetContext: async (contextKey, execute) => {
          if (
            contextKey === agKeyA &&
            restoreStartA > 0 &&
            Date.now() - restoreStartA >= 30_000
          ) {
            t30GetCountA += 1;
            // Call 1 at T=30s is #retryRestore's outer getContext; Call 2 is
            // setTargetResidency("active")'s internal pre-write GET!
            if (t30GetCountA === 2) {
              secondGetBlockedA.resolve();
              await secondGetGateA.promise;
            }
          }
          return execute();
        },
      },
    );
    cleanups.push(async () => {
      secondGetGateA.resolve();
      await hA.cleanup();
    });

    await hA.application.startRuntimeState();
    restoreStartA = Date.now();
    await hA.application.agentManager.restore();

    const activeWritesBeforeCloseA = hA.residencyWrites.filter(
      (w) => w.contextKey === agKeyA && w.targetResidency === "active",
    ).length;
    await vi.advanceTimersByTimeAsync(30_000);
    await secondGetBlockedA.promise;

    // close() MUST return immediately with ZERO timer advance!
    await hA.application.agentManager.close();
    // Even after unlocking the old GET gate post-close, ZERO active writes occur!
    secondGetGateA.resolve();
    await flushIO(6);
    expect(
      hA.residencyWrites.filter(
        (w) => w.contextKey === agKeyA && w.targetResidency === "active",
      ).length,
    ).toBe(activeWritesBeforeCloseA);
    await hA.cleanup();
    cleanups.pop();
    vi.useRealTimers();

    // Subcase B: T=30s active POST inside persistTargetResidency("active")
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "Date", "performance"],
    });
    const agRefB = refOf("agent-ag-r6-p2-2b", "room-ag-r6-p2-2b");
    const agKeyB = encodeExecutionContextRef(agRefB);
    let restoreStartB = 0;
    let interceptedPostB = false;
    const postBlockedB = deferredSignal();
    const postGateB = deferredSignal();

    const hB = await createIsolatedHarness(
      [
        {
          agentId: "agent-ag-r6-p2-2b",
          roomId: "room-ag-r6-p2-2b",
          runtimeType: "antigravity",
          model: ANTIGRAVITY_MODEL,
          initialResidency: "active",
          queuedRunId: "run-r6-p2-2b",
        },
      ],
      {
        initialAntigravityStatus: "error",
        onSetContextResidency: async (body, execute) => {
          if (
            body.context_key === agKeyB &&
            body.target_residency === "active" &&
            restoreStartB > 0 &&
            Date.now() - restoreStartB >= 30_000 &&
            !interceptedPostB
          ) {
            interceptedPostB = true;
            postBlockedB.resolve();
            await postGateB.promise;
          }
          return execute();
        },
      },
    );
    cleanups.push(async () => {
      postGateB.resolve();
      await hB.cleanup();
    });

    await hB.application.startRuntimeState();
    restoreStartB = Date.now();
    await hB.application.agentManager.restore();

    const activeWritesBeforeCloseB = hB.residencyWrites.filter(
      (w) => w.contextKey === agKeyB && w.targetResidency === "active",
    ).length;
    await vi.advanceTimersByTimeAsync(30_000);
    await postBlockedB.promise;

    await hB.application.agentManager.close();
    postGateB.resolve();
    await flushIO(6);
    expect(
      hB.residencyWrites.filter(
        (w) => w.contextKey === agKeyB && w.targetResidency === "active",
      ).length,
    ).toBe(activeWritesBeforeCloseB);
    await hB.cleanup();
    cleanups.pop();
    vi.useRealTimers();

    // Subcase C: T=63s MCP exhaustion suspend GET aborts immediately on close()
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "Date", "performance"],
    });
    const agRefC = refOf("agent-ag-r6-p2-2c", "room-ag-r6-p2-2c");
    const agKeyC = encodeExecutionContextRef(agRefC);
    let mcpCallsC = 0;
    let interceptedSuspendGetC = false;
    const suspendGetBlockedC = deferredSignal();
    const suspendGetGateC = deferredSignal();

    const hC = await createIsolatedHarness(
      [
        {
          agentId: "agent-ag-r6-p2-2c",
          roomId: "room-ag-r6-p2-2c",
          runtimeType: "antigravity",
          model: ANTIGRAVITY_MODEL,
          initialResidency: "active",
          queuedRunId: "run-r6-p2-2c",
        },
      ],
      {
        initialAntigravityStatus: "ready",
        mcpContextResolver: {
          resolve: async () => {
            mcpCallsC += 1;
            throw new TeamHubMcpContextResolverError("resolver_unavailable");
          },
        },
        onGetContext: async (contextKey, execute) => {
          if (
            contextKey === agKeyC &&
            mcpCallsC >= 7 &&
            !interceptedSuspendGetC
          ) {
            interceptedSuspendGetC = true;
            suspendGetBlockedC.resolve();
            await suspendGetGateC.promise;
          }
          return execute();
        },
      },
    );
    cleanups.push(async () => {
      suspendGetGateC.resolve();
      await hC.cleanup();
    });

    await hC.application.startRuntimeState();
    await hC.application.agentManager.restore();
    await vi.advanceTimersByTimeAsync(64_000);
    await suspendGetBlockedC.promise;

    await hC.application.agentManager.close();
    suspendGetGateC.resolve();
    await flushIO(4);
    expect(
      hC.residencyWrites.filter(
        (w) => w.contextKey === agKeyC && w.targetResidency === "suspended",
      ),
    ).toEqual([]);
  });

  it("Round 6 P2-3: preserves inline-snapshot retry provenance and 5-attempt budget across persistent getContext 503 and active POST 503 while keeping LocalComputerOfflineError unbounded", async () => {
    for (const faultTarget of ["getContext", "activePost"] as const) {
      vi.useFakeTimers({
        toFake: ["setTimeout", "clearTimeout", "Date", "performance"],
      });
      const suffix = `r6-p2-3-${faultTarget}`;
      const codexRef = refOf(`agent-codex-${suffix}`, `room-codex-${suffix}`);
      const codexKey = encodeExecutionContextRef(codexRef);
      let workStateCalls = 0;
      let triggeredInitialSnapshot503 = false;
      let persistentFaultEnabled = true;
      let injectedRetry503s = 0;

      const h = await createIsolatedHarness(
        [
          {
            agentId: `agent-codex-${suffix}`,
            roomId: `room-codex-${suffix}`,
            runtimeType: "codex",
            model: `codex-unoffered-${suffix}`,
            initialResidency: "suspended",
          },
        ],
        {
          onGetWorkState: async (contextKey, execute) => {
            if (contextKey === codexKey) {
              workStateCalls += 1;
              // Call 1: context.open(); Call 2: initial inline failure sweep
              // snapshot -> inject 503 to enter inline-snapshot retry mode!
              if (workStateCalls === 2) {
                triggeredInitialSnapshot503 = true;
                throw new TeamHubRuntimeStateError(
                  503,
                  "initial inline snapshot 503",
                  "UNAVAILABLE",
                  true,
                );
              }
            }
            return execute();
          },
          onGetContext: async (contextKey, execute) => {
            if (
              faultTarget === "getContext" &&
              contextKey === codexKey &&
              triggeredInitialSnapshot503 &&
              persistentFaultEnabled
            ) {
              injectedRetry503s += 1;
              throw new TeamHubRuntimeStateError(
                503,
                "persistent getContext 503 during inline snapshot retry",
                "UNAVAILABLE",
                true,
              );
            }
            return execute();
          },
          onSetContextResidency: async (body, execute) => {
            if (
              faultTarget === "activePost" &&
              body.context_key === codexKey &&
              body.target_residency === "active" &&
              triggeredInitialSnapshot503 &&
              persistentFaultEnabled
            ) {
              injectedRetry503s += 1;
              throw new TeamHubRuntimeStateError(
                503,
                "persistent active POST 503 during inline snapshot retry",
                "UNAVAILABLE",
                true,
              );
            }
            return execute();
          },
        },
      );
      cleanups.push(h.cleanup);

      await h.application.startRuntimeState();
      await h.application.agentManager.restore();

      if (!(h.application.agentManager instanceof ExecutorRegistry)) {
        throw new Error("Expected ExecutorRegistry instance");
      }
      const registry = h.application.agentManager;

      h.enqueueRun(
        codexKey,
        `run-${suffix}`,
        `msg-${suffix}`,
        `Inline snapshot 503 followed by ${faultTarget} 503 [msg-${suffix}]`,
      );
      h.application.runWakes!.wake(codexKey, "queued");

      // Advance 360s: retries MUST stay strictly bounded to 5 attempts
      // (1+2+4+8+16 = 31s) and pause in await_recovery (NOT 15+ unbounded
      // ordinary retries over 360s!).
      for (let elapsed = 0; elapsed < 360_000; elapsed += 10_000) {
        await vi.advanceTimersByTimeAsync(10_000);
        await h.sendHeartbeat();
        await flushIO(4);
      }

      expect(triggeredInitialSnapshot503).toBe(true);
      expect(injectedRetry503s).toBe(5);
      const paused = registry.inspectPendingClaimReconcile(codexRef);
      expect(paused?.mode).toBe("await_recovery");
      expect(paused?.pausedReason).toBe("snapshot_unavailable");
      expect(paused?.attempts).toBe(5);

      // Clear fault and send explicit wake -> recovers cleanly and settles!
      persistentFaultEnabled = false;
      h.application.runWakes!.wake(codexKey, "queued");
      await waitUntil(
        () => h.finishedRuns.some((r) => r.runId === `run-${suffix}`),
        `${suffix}: recovered and settled after fault cleared`,
      );
      expect(
        h.finishedRuns.find((r) => r.runId === `run-${suffix}`)?.terminal,
      ).toMatchObject({
        type: "failed",
        failure: { code: "model_not_offered" },
      });

      await h.cleanup();
      cleanups.pop();
      vi.useRealTimers();
    }

    // Subcase C: genuine LocalComputerOfflineError during inline-snapshot retry
    // remains unbounded (never pauses in await_recovery or kills the Run) and
    // resumes cleanly when the computer reconnects after >600s!
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "Date", "performance"],
    });
    const agRefOff = refOf(
      "agent-ag-r6-p2-3-offline",
      "room-ag-r6-p2-3-offline",
    );
    const agKeyOff = encodeExecutionContextRef(agRefOff);
    let workStateCallsOff = 0;
    let triggeredInitial503Off = false;

    const hOff = await createIsolatedHarness(
      [
        {
          agentId: "agent-ag-r6-p2-3-offline",
          roomId: "room-ag-r6-p2-3-offline",
          runtimeType: "antigravity",
          model: ANTIGRAVITY_MODEL,
          initialResidency: "suspended",
        },
      ],
      {
        initialAntigravityStatus: "authentication_required",
        onGetWorkState: async (contextKey, execute) => {
          if (contextKey === agKeyOff) {
            workStateCallsOff += 1;
            if (workStateCallsOff === 2) {
              triggeredInitial503Off = true;
              throw new TeamHubRuntimeStateError(
                503,
                "initial inline snapshot 503 before disconnect",
                "UNAVAILABLE",
                true,
              );
            }
          }
          return execute();
        },
      },
    );
    cleanups.push(hOff.cleanup);

    await hOff.application.startRuntimeState();
    await hOff.application.agentManager.restore();

    if (!(hOff.application.agentManager instanceof ExecutorRegistry)) {
      throw new Error("Expected ExecutorRegistry instance");
    }
    const registryOff = hOff.application.agentManager;

    hOff.enqueueRun(
      agKeyOff,
      "run-r6-p2-3-offline",
      "msg-r6-p2-3-offline",
      "Run surviving computer disconnect during inline snapshot retry [msg-r6-p2-3-offline]",
    );
    hOff.application.runWakes!.wake(agKeyOff, "queued");
    await waitUntil(
      () => triggeredInitial503Off,
      "initial inline snapshot 503 triggered",
    );

    // Computer disconnects before the 1s retry -> LocalComputerOfflineError
    // must keep active intent unbounded across >600s!
    await hOff.disconnectRunner();
    for (let elapsed = 0; elapsed < 660_000; elapsed += 30_000) {
      await vi.advanceTimersByTimeAsync(30_000);
      await flushIO(2);
    }
    expect(registryOff.inspectPendingClaimReconcile(agRefOff)).toBeNull();
    expect(hOff.storedContexts.get(agKeyOff)?.target_residency).toBe("active");
    expect(hOff.runStatusCounts()).toEqual({
      queued: 1,
      running: 0,
      succeeded: 0,
      failed: 0,
      canceled: 0,
    });

    // Computer reconnects with Antigravity ready -> Run executes exact-once!
    await hOff.reconnectRunner(
      makeDiagnostics({ codexReady: true, antigravityStatus: "ready" }),
    );
    await waitUntil(
      () => hOff.finishedRuns.some((r) => r.runId === "run-r6-p2-3-offline"),
      "Run succeeded exact-once after computer reconnected",
    );
    expect(hOff.runStatusCounts()).toEqual({
      queued: 0,
      running: 0,
      succeeded: 1,
      failed: 0,
      canceled: 0,
    });
  });

  it("Round 7 P1-1: never kills same-Inbox coalesced input-B appended to queued Run A (both missed wake before T=750s claimRun and normal wake during T=751s exhausted_resnapshot claimRun)", async () => {
    // Subcase A: T=750s claimRun preceded by missed-wake same-Inbox input-B
    // coalescing into queued Run A (run_id and deduplicated initial_source_ids unchanged).
    {
      vi.useFakeTimers({
        toFake: ["setTimeout", "clearTimeout", "Date", "performance"],
      });
      const agRef = refOf("agent-ag-r7-p1-1-a", "room-ag-r7-p1-1-a");
      const agKey = encodeExecutionContextRef(agRef);
      const startedAtMs = Date.now();
      let coalescedBeforeClaim = false;

      const h = await createIsolatedHarness(
        [
          {
            agentId: "agent-ag-r7-p1-1-a",
            roomId: "room-ag-r7-p1-1-a",
            runtimeType: "antigravity",
            model: ANTIGRAVITY_MODEL,
            initialResidency: "active",
            queuedRunId: "run-r7-p1-1-a",
          },
        ],
        {
          initialAntigravityStatus: "error",
          onClaimRun: async (body, execute) => {
            if (
              body.context_key === agKey &&
              Date.now() - startedAtMs >= 750_000 &&
              !coalescedBeforeClaim
            ) {
              coalescedBeforeClaim = true;
              // Coalesce input-B into the SAME queued Run A on the SAME Inbox
              // with a MISSED wake (run_id and initial_source_ids unchanged!).
              h.enqueueRun(
                agKey,
                "run-r7-p1-1-a-coalesced-unused",
                "msg-r7-p1-1-a-input-b",
                "Same-inbox coalesced B (missed wake) [msg-r7-p1-1-a-input-b]",
                {
                  inputMode: "inbox",
                  sourceInboxId: "room-ag-r7-p1-1-a",
                  sourceInboxIds: ["room-ag-r7-p1-1-a"],
                },
              );
              const runA = h.runs.get("run-r7-p1-1-a");
              expect(runA?.inputs).toHaveLength(2);
              expect(runA?.initialInputIds).toEqual([
                "msg-run-r7-p1-1-a",
                "msg-r7-p1-1-a-input-b",
              ]);
            }
            return execute();
          },
        },
      );
      cleanups.push(h.cleanup);

      await h.application.startRuntimeState();
      await h.application.agentManager.restore();

      for (let elapsed = 0; elapsed < 750_000; elapsed += 30_000) {
        await vi.advanceTimersByTimeAsync(30_000);
        await h.sendHeartbeat();
      }
      await waitUntil(
        () => coalescedBeforeClaim,
        "Subcase A: T=750s claimRun observed coalesced [input-A, input-B]",
      );
      await vi.advanceTimersByTimeAsync(5_000);
      await flushIO(6);

      // Neither input-A nor input-B may be killed; Run A was requeued intact!
      expect(h.runStatusCounts().failed).toBe(0);
      expect(h.runs.get("run-r7-p1-1-a")?.status).toBe("queued");
      expect(h.runs.get("run-r7-p1-1-a")?.initialInputIds).toEqual([
        "msg-run-r7-p1-1-a",
        "msg-r7-p1-1-a-input-b",
      ]);

      // Runtime recovers -> BOTH input-A and input-B execute exact-once!
      await h.sendDiagnostics(
        makeDiagnostics({ codexReady: true, antigravityStatus: "ready" }),
      );
      await waitUntil(
        () =>
          h.finishedRuns.some(
            (r) =>
              r.runId === "run-r7-p1-1-a" && r.terminal.type === "succeeded",
          ),
        "Subcase A: coalesced Run A [input-A, input-B] succeeded after recovery",
      );
      expect(h.finishedRuns[0]?.inputIds).toEqual([
        "msg-run-r7-p1-1-a",
        "msg-r7-p1-1-a-input-b",
      ]);
      expect(
        h.operationStarts.filter(
          (op) =>
            op.deliveredText.includes("Queued prompt for agent-ag-r7-p1-1-a") &&
            op.deliveredText.includes("msg-r7-p1-1-a-input-b"),
        ),
      ).toHaveLength(1);
      expect(h.runStatusCounts()).toEqual({
        queued: 0,
        running: 0,
        succeeded: 1,
        failed: 0,
        canceled: 0,
      });

      await h.cleanup();
      cleanups.pop();
      vi.useRealTimers();
    }

    // Subcase B: Periodic traffic forces T=751s exhausted_resnapshot; during
    // T=751s claimRun, same-Inbox input-B arrives WITH normal wake and
    // coalesces into Run A -> neither input-A nor input-B may be killed!
    {
      vi.useFakeTimers({
        toFake: ["setTimeout", "clearTimeout", "Date", "performance"],
      });
      const agRef = refOf("agent-ag-r7-p1-1-b", "room-ag-r7-p1-1-b");
      const agKey = encodeExecutionContextRef(agRef);
      const startedAtMs = Date.now();
      let coalescedDuringResnapshot = false;

      const h = await createIsolatedHarness(
        [
          {
            agentId: "agent-ag-r7-p1-1-b",
            roomId: "room-ag-r7-p1-1-b",
            runtimeType: "antigravity",
            model: ANTIGRAVITY_MODEL,
            initialResidency: "active",
            queuedRunId: "run-r7-p1-1-b",
          },
        ],
        {
          initialAntigravityStatus: "error",
          onClaimRun: async (body, execute) => {
            if (
              body.context_key === agKey &&
              Date.now() - startedAtMs >= 751_000 &&
              !coalescedDuringResnapshot
            ) {
              coalescedDuringResnapshot = true;
              h.enqueueRun(
                agKey,
                "run-r7-p1-1-b-coalesced-unused",
                "msg-r7-p1-1-b-input-b",
                "Same-inbox coalesced B during resnapshot [msg-r7-p1-1-b-input-b]",
                {
                  inputMode: "inbox",
                  sourceInboxId: "room-ag-r7-p1-1-b",
                  sourceInboxIds: ["room-ag-r7-p1-1-b"],
                },
              );
              h.application.runWakes!.wake(agKey, "queued");
              expect(h.runs.get("run-r7-p1-1-b")?.inputs).toHaveLength(2);
            }
            return execute();
          },
        },
      );
      cleanups.push(h.cleanup);

      await h.application.startRuntimeState();
      await h.application.agentManager.restore();

      // Inject a separate-inbox Run at T=720s so T=750s hits boundary_unknown
      // and transitions into T=751s exhausted_resnapshot.
      for (let elapsed = 0; elapsed < 750_000; elapsed += 30_000) {
        await vi.advanceTimersByTimeAsync(30_000);
        await h.sendHeartbeat();
        if (elapsed + 30_000 === 720_000) {
          h.enqueueRun(
            agKey,
            "run-r7-p1-1-b-sep",
            "msg-r7-p1-1-b-sep",
            "Separate inbox run at 720s [msg-r7-p1-1-b-sep]",
            {
              inputMode: "inbox",
              sourceInboxId: "room-other-r7-p1-1-b",
              sourceInboxIds: ["room-other-r7-p1-1-b"],
            },
          );
          h.application.runWakes!.wake(agKey, "queued");
        }
      }
      await vi.advanceTimersByTimeAsync(2_000);
      await waitUntil(
        () => coalescedDuringResnapshot,
        "Subcase B: T=751s resnapshot claimRun observed coalesced [input-A, input-B]",
      );
      await vi.advanceTimersByTimeAsync(5_000);
      await flushIO(6);

      // Neither input-A nor input-B was killed!
      expect(h.runStatusCounts().failed).toBe(0);
      expect(h.runs.get("run-r7-p1-1-b")?.status).toBe("queued");

      await h.sendDiagnostics(
        makeDiagnostics({ codexReady: true, antigravityStatus: "ready" }),
      );
      await waitUntil(
        () =>
          h.finishedRuns.some(
            (r) =>
              r.runId === "run-r7-p1-1-b" && r.terminal.type === "succeeded",
          ) &&
          h.finishedRuns.some(
            (r) =>
              r.runId === "run-r7-p1-1-b-sep" &&
              r.terminal.type === "succeeded",
          ),
        "Subcase B: coalesced Run A [input-A, input-B] and separate Run both succeeded",
      );
      expect(
        h.finishedRuns.find((r) => r.runId === "run-r7-p1-1-b")?.inputIds,
      ).toEqual(["msg-run-r7-p1-1-b", "msg-r7-p1-1-b-input-b"]);
      expect(
        h.operationStarts.filter((op) =>
          op.deliveredText.includes("msg-r7-p1-1-b-input-b"),
        ),
      ).toHaveLength(1);
      expect(h.runStatusCounts()).toEqual({
        queued: 0,
        running: 0,
        succeeded: 2,
        failed: 0,
        canceled: 0,
      });

      await h.cleanup();
      cleanups.pop();
      vi.useRealTimers();
    }
  });

  it("Round 7 P1-2: continuous error + 240s traffic + separate Run B arriving with wake during final GET or final claimRun never restarts 750s budget or starves Run A", async () => {
    for (const interceptPhase of ["final_get", "final_claim"] as const) {
      vi.useFakeTimers({
        toFake: ["setTimeout", "clearTimeout", "Date", "performance"],
      });
      const suffix = `r7-p1-2-${interceptPhase}`;
      const agRef = refOf(`agent-ag-${suffix}`, `room-ag-${suffix}`);
      const agKey = encodeExecutionContextRef(agRef);
      const startedAtMs = Date.now();
      let injectedDuringFinal = 0;

      const h = await createIsolatedHarness(
        [
          {
            agentId: `agent-ag-${suffix}`,
            roomId: `room-ag-${suffix}`,
            runtimeType: "antigravity",
            model: ANTIGRAVITY_MODEL,
            initialResidency: "active",
            queuedRunId: `run-earliest-a-${suffix}`,
          },
        ],
        {
          initialAntigravityStatus: "error",
          ...(interceptPhase === "final_get"
            ? {
                onGetContext: async (contextKey, execute) => {
                  if (
                    contextKey === agKey &&
                    Date.now() - startedAtMs >= 750_000 &&
                    injectedDuringFinal < 2
                  ) {
                    injectedDuringFinal += 1;
                    const runId = `run-b-during-get-${injectedDuringFinal}-${suffix}`;
                    h.enqueueRun(
                      agKey,
                      runId,
                      `msg-${runId}`,
                      `Separate B during final GET #${injectedDuringFinal} [msg-${runId}]`,
                      {
                        inputMode: "inbox",
                        sourceInboxId: `room-sep-get-${injectedDuringFinal}-${suffix}`,
                        sourceInboxIds: [
                          `room-sep-get-${injectedDuringFinal}-${suffix}`,
                        ],
                      },
                    );
                    h.application.runWakes!.wake(agKey, "queued");
                  }
                  return execute();
                },
              }
            : {
                onClaimRun: async (body, execute) => {
                  const res = await execute();
                  if (
                    body.context_key === agKey &&
                    Date.now() - startedAtMs >= 750_000 &&
                    injectedDuringFinal < 3
                  ) {
                    injectedDuringFinal += 1;
                    const runId = `run-b-during-claim-${injectedDuringFinal}-${suffix}`;
                    h.enqueueRun(
                      agKey,
                      runId,
                      `msg-${runId}`,
                      `Separate B during final claim #${injectedDuringFinal} [msg-${runId}]`,
                      {
                        inputMode: "inbox",
                        sourceInboxId: `room-sep-claim-${injectedDuringFinal}-${suffix}`,
                        sourceInboxIds: [
                          `room-sep-claim-${injectedDuringFinal}-${suffix}`,
                        ],
                      },
                    );
                    h.application.runWakes!.wake(agKey, "queued");
                  }
                  return res;
                },
              }),
        },
      );
      cleanups.push(h.cleanup);

      await h.application.startRuntimeState();
      await h.application.agentManager.restore();

      // Periodic 240s ordinary traffic on separate inboxes up to T=750s.
      let nextTrafficAt = 240_000;
      let trafficIdx = 0;
      for (let elapsed = 0; elapsed < 750_000; elapsed += 10_000) {
        await vi.advanceTimersByTimeAsync(10_000);
        const nowElapsed = elapsed + 10_000;
        if (nowElapsed % 30_000 === 0) {
          await h.sendHeartbeat();
        }
        if (
          interceptPhase === "final_get" &&
          nowElapsed === nextTrafficAt &&
          nowElapsed < 750_000
        ) {
          trafficIdx += 1;
          nextTrafficAt += 240_000;
          const runId = `run-traffic-${trafficIdx}-${suffix}`;
          h.enqueueRun(
            agKey,
            runId,
            `msg-${runId}`,
            `Periodic traffic ${trafficIdx} [msg-${runId}]`,
            {
              inputMode: "inbox",
              sourceInboxId: `room-traffic-${trafficIdx}-${suffix}`,
              sourceInboxIds: [`room-traffic-${trafficIdx}-${suffix}`],
            },
          );
          h.application.runWakes!.wake(agKey, "queued");
        }
        await flushIO(4);
      }
      // Advance just 10s past T=750s (to T=760s — NOT 3060s!): earliest Run A
      // MUST have settled cleanly via bounded exhausted_resnapshot!
      await vi.advanceTimersByTimeAsync(10_000);
      await flushIO(6);

      expect(injectedDuringFinal).toBeGreaterThanOrEqual(1);
      const settledA = h.finishedRuns.find(
        (r) => r.runId === `run-earliest-a-${suffix}`,
      );
      expect(settledA?.terminal).toMatchObject({
        type: "failed",
        failure: { code: "computer_unavailable" },
      });
      // Every newer Run B / periodic traffic Run stayed queued (never killed).
      expect(
        h.finishedRuns.filter((r) => r.terminal.type === "failed"),
      ).toHaveLength(1);

      // Recovery executes every remaining newer Run exact-once!
      await h.sendDiagnostics(
        makeDiagnostics({ codexReady: true, antigravityStatus: "ready" }),
      );
      const expectedSucceeded = h.runs.size - 1;
      await waitUntil(
        () => h.runStatusCounts().succeeded === expectedSucceeded,
        `${interceptPhase}: all ${expectedSucceeded} newer Runs succeed after recovery`,
      );
      expect(h.runStatusCounts()).toEqual({
        queued: 0,
        running: 0,
        succeeded: expectedSucceeded,
        failed: 1,
        canceled: 0,
      });

      await h.cleanup();
      cleanups.pop();
      vi.useRealTimers();
    }
  });

  it("Round 7 P1-3: sole ready arriving before retry getContext or active POST returns first 403 or 5th 503 never creates await_recovery and immediately activates (all 4 combinations)", async () => {
    const cases = [
      { failPoint: "getContext", errorKind: "first_403" },
      { failPoint: "getContext", errorKind: "fifth_503" },
      { failPoint: "activePost", errorKind: "first_403" },
      { failPoint: "activePost", errorKind: "fifth_503" },
    ] as const;

    for (const tc of cases) {
      vi.useFakeTimers({
        toFake: ["setTimeout", "clearTimeout", "Date", "performance"],
      });
      const suffix = `r7-p1-3-${tc.failPoint}-${tc.errorKind}`;
      const agRef = refOf(`agent-ag-${suffix}`, `room-ag-${suffix}`);
      const agKey = encodeExecutionContextRef(agRef);
      const targetFailureNumber = tc.errorKind === "first_403" ? 1 : 5;
      let workStateCalls = 0;
      let initialWorkState503Done = false;
      let retryFaultCount = 0;
      const inFlightErrorGate = deferredSignal();
      const inFlightErrorStarted = deferredSignal();
      let faultCleared = false;

      const h = await createIsolatedHarness(
        [
          {
            agentId: `agent-ag-${suffix}`,
            roomId: `room-ag-${suffix}`,
            runtimeType: "antigravity",
            model: ANTIGRAVITY_MODEL,
            initialResidency: "active",
          },
        ],
        {
          initialAntigravityStatus: "authentication_required",
          onGetWorkState: async (contextKey, execute) => {
            if (contextKey === agKey && h.runs.size > 0) {
              workStateCalls += 1;
              // Call 1: context.open(); Call 2: initial inline failure sweep
              // snapshot -> inject 503 to enter inline-snapshot retry mode!
              if (workStateCalls === 2 && !initialWorkState503Done) {
                initialWorkState503Done = true;
                throw new TeamHubRuntimeStateError(
                  503,
                  "Initial inline snapshot 503",
                  "UNAVAILABLE",
                  true,
                );
              }
            }
            return execute();
          },
          ...(tc.failPoint === "getContext"
            ? {
                onGetContext: async (contextKey, execute) => {
                  if (
                    contextKey === agKey &&
                    initialWorkState503Done &&
                    !faultCleared
                  ) {
                    retryFaultCount += 1;
                    if (retryFaultCount === targetFailureNumber) {
                      inFlightErrorStarted.resolve();
                      await inFlightErrorGate.promise;
                    }
                    if (tc.errorKind === "first_403") {
                      throw new TeamHubRuntimeStateError(
                        403,
                        "Forbidden on retry getContext",
                        "FORBIDDEN",
                        false,
                      );
                    }
                    throw new TeamHubRuntimeStateError(
                      503,
                      `Retry getContext 503 #${retryFaultCount}`,
                      "UNAVAILABLE",
                      true,
                    );
                  }
                  return execute();
                },
              }
            : {
                onSetContextResidency: async (body, execute) => {
                  if (
                    body.context_key === agKey &&
                    body.target_residency === "active" &&
                    initialWorkState503Done &&
                    !faultCleared
                  ) {
                    retryFaultCount += 1;
                    if (retryFaultCount === targetFailureNumber) {
                      inFlightErrorStarted.resolve();
                      await inFlightErrorGate.promise;
                    }
                    if (tc.errorKind === "first_403") {
                      throw new TeamHubRuntimeStateError(
                        403,
                        "Forbidden on retry active POST",
                        "FORBIDDEN",
                        false,
                      );
                    }
                    throw new TeamHubRuntimeStateError(
                      503,
                      `Retry active POST 503 #${retryFaultCount}`,
                      "UNAVAILABLE",
                      true,
                    );
                  }
                  return execute();
                },
              }),
        },
      );
      cleanups.push(async () => {
        inFlightErrorGate.resolve();
        await h.cleanup();
      });

      await h.application.startRuntimeState();
      await h.application.agentManager.restore();

      if (!(h.application.agentManager instanceof ExecutorRegistry)) {
        throw new Error("Expected ExecutorRegistry instance");
      }
      const registry = h.application.agentManager;

      h.enqueueRun(
        agKey,
        `run-${suffix}`,
        `msg-${suffix}`,
        `Prompt for ${suffix} [msg-${suffix}]`,
      );
      h.application.runWakes!.wake(agKey, "queued");
      await waitUntil(
        () => initialWorkState503Done,
        `${suffix}: initial inline snapshot 503 triggered`,
      );

      // Advance backoff timers until the target failing retry (1st 403 or 5th 503) is in flight.
      for (const stepMs of [1_000, 2_000, 4_000, 8_000, 16_000]) {
        if (retryFaultCount >= targetFailureNumber) break;
        await vi.advanceTimersByTimeAsync(stepMs);
        await flushIO(4);
      }
      await inFlightErrorStarted.promise;

      // BEFORE the failing response returns, clear the fault and emit the SOLE
      // Antigravity `ready` event!
      faultCleared = true;
      await h.sendDiagnostics(
        makeDiagnostics({ codexReady: true, antigravityStatus: "ready" }),
      );
      await flushIO(2);

      // Now release the stale error response -> MUST NOT pause in await_recovery,
      // MUST immediately activate and execute Run exact-once (without scanNow or manual wake)!
      inFlightErrorGate.resolve();
      await waitUntil(
        () =>
          h.finishedRuns.some(
            (r) =>
              r.runId === `run-${suffix}` && r.terminal.type === "succeeded",
          ),
        `${suffix}: sole ready executed Run immediately without await_recovery pause`,
      );
      await flushIO(4);

      expect(registry.inspectPendingClaimReconcile(agRef)).toBeNull();
      expect(
        h.logs.some(
          (entry) => entry.event === "activation.claim_reconcile_paused",
        ),
      ).toBe(false);
      expect(h.runStatusCounts()).toEqual({
        queued: 0,
        running: 0,
        succeeded: 1,
        failed: 0,
        canceled: 0,
      });
      expect(
        h.operationStarts.filter((op) =>
          op.deliveredText.includes(`msg-${suffix}`),
        ),
      ).toHaveLength(1);

      await h.cleanup();
      cleanups.pop();
      vi.useRealTimers();
    }
  });

  it("Round 7 P2-1: drains 5 pre-existing independent ordinary Runs promptly after T=750s (not 3754s) while protecting a newly arriving 6th Run", async () => {
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "Date", "performance"],
    });
    const agRef = refOf("agent-ag-r7-p2-1", "room-ag-r7-p2-1");
    const agKey = encodeExecutionContextRef(agRef);
    const startedAtMs = Date.now();
    const settledAtSec: number[] = [];

    const h = await createIsolatedHarness(
      [
        {
          agentId: "agent-ag-r7-p2-1",
          roomId: "room-ag-r7-p2-1",
          runtimeType: "antigravity",
          model: ANTIGRAVITY_MODEL,
          initialResidency: "active",
          queuedRunId: "run-r7-p2-1-pre-1",
        },
      ],
      {
        initialAntigravityStatus: "error",
        onFinishRun: async (body, execute) => {
          const res = await execute();
          if (body.context_key === agKey) {
            settledAtSec.push(Math.round((Date.now() - startedAtMs) / 1000));
          }
          return res;
        },
      },
    );
    cleanups.push(h.cleanup);

    // Enqueue 4 additional independent ordinary Runs from distinct Inboxes
    // BEFORE startup (5 pre-existing ordinary Runs total).
    for (let i = 2; i <= 5; i += 1) {
      h.enqueueRun(
        agKey,
        `run-r7-p2-1-pre-${i}`,
        `msg-r7-p2-1-pre-${i}`,
        `Pre-existing ordinary Run #${i} [msg-r7-p2-1-pre-${i}]`,
        {
          inputMode: "inbox",
          sourceInboxId: `room-r7-p2-1-inbox-${i}`,
          sourceInboxIds: [`room-r7-p2-1-inbox-${i}`],
        },
      );
    }

    await h.application.startRuntimeState();
    await h.application.agentManager.restore();

    // Advance to T=750s with zero new traffic.
    for (let elapsed = 0; elapsed < 750_000; elapsed += 30_000) {
      await vi.advanceTimersByTimeAsync(30_000);
      await h.sendHeartbeat();
    }

    // At T=750.5s inject a brand-new 6th Run (from a 6th Inbox, lost wake):
    // it MUST NOT be swept with the 5 pre-existing Runs!
    await vi.advanceTimersByTimeAsync(500);
    h.enqueueRun(
      agKey,
      "run-r7-p2-1-new-6",
      "msg-r7-p2-1-new-6",
      "Brand-new Run #6 after T=750s [msg-r7-p2-1-new-6]",
      {
        inputMode: "inbox",
        sourceInboxId: "room-r7-p2-1-inbox-6",
        sourceInboxIds: ["room-r7-p2-1-inbox-6"],
      },
    );

    // Advance just 15 seconds past T=750s (to T=765.5s — way below 3754s!).
    for (let s = 0; s < 15; s += 1) {
      await vi.advanceTimersByTimeAsync(1_000);
      await flushIO(4);
    }

    // All 5 pre-existing Runs MUST have failed cleanly within ~750..760s!
    for (let i = 1; i <= 5; i += 1) {
      const finished = h.finishedRuns.find(
        (r) => r.runId === `run-r7-p2-1-pre-${i}`,
      );
      expect(finished?.terminal).toMatchObject({
        type: "failed",
        failure: { code: "computer_unavailable" },
      });
    }
    expect(settledAtSec).toHaveLength(5);
    expect(Math.max(...settledAtSec)).toBeLessThanOrEqual(765);

    // Brand-new 6th Run MUST still be queued (NOT killed) and succeed on recovery!
    expect(h.runs.get("run-r7-p2-1-new-6")?.status).toBe("queued");

    await h.sendDiagnostics(
      makeDiagnostics({ codexReady: true, antigravityStatus: "ready" }),
    );
    await waitUntil(
      () =>
        h.finishedRuns.some(
          (r) =>
            r.runId === "run-r7-p2-1-new-6" && r.terminal.type === "succeeded",
        ),
      "brand-new 6th Run succeeded exact-once after recovery",
    );
    expect(h.runStatusCounts()).toEqual({
      queued: 0,
      running: 0,
      succeeded: 1,
      failed: 5,
      canceled: 0,
    });
  });

  it("Round 7 P2-2: compensates committed POST suspended when ordinary Inbox B arrives in flight with ready, input wake, or post-write getWorkState 503 (all 3 subcases)", async () => {
    for (const subcase of [
      "ready_during_post",
      "input_wake_during_post",
      "post_write_workstate_503",
    ] as const) {
      vi.useFakeTimers({
        toFake: ["setTimeout", "clearTimeout", "Date", "performance"],
      });
      const suffix = `r7-p2-2-${subcase}`;
      const agRef = refOf(`agent-ag-${suffix}`, `room-ag-${suffix}`);
      const agKey = encodeExecutionContextRef(agRef);
      const postStarted = deferredSignal();
      const postGate = deferredSignal();
      let interceptedPost = false;
      let postWrite503Injected = false;

      const h = await createIsolatedHarness(
        [
          {
            agentId: `agent-ag-${suffix}`,
            roomId: `room-ag-${suffix}`,
            runtimeType: "antigravity",
            model: ANTIGRAVITY_MODEL,
            initialResidency: "active",
            queuedRunId: `run-a-${suffix}`,
          },
        ],
        {
          initialAntigravityStatus: "error",
          onSetContextResidency: async (body, execute) => {
            if (
              body.context_key === agKey &&
              body.target_residency === "suspended" &&
              !interceptedPost
            ) {
              interceptedPost = true;
              const result = await execute(); // POST suspended commits 200 OK on TeamHub!
              postStarted.resolve();
              await postGate.promise;
              return result;
            }
            return execute();
          },
          onGetWorkState: async (contextKey, execute) => {
            if (
              subcase === "post_write_workstate_503" &&
              contextKey === agKey &&
              interceptedPost &&
              !postWrite503Injected
            ) {
              postWrite503Injected = true;
              throw new TeamHubRuntimeStateError(
                503,
                "Transient post-write getWorkState 503",
                "UNAVAILABLE",
                true,
              );
            }
            return execute();
          },
        },
      );
      cleanups.push(async () => {
        postGate.resolve();
        await h.cleanup();
      });

      await h.application.startRuntimeState();
      await h.application.agentManager.restore();

      for (let elapsed = 0; elapsed < 750_000; elapsed += 30_000) {
        await vi.advanceTimersByTimeAsync(30_000);
        await h.sendHeartbeat();
      }
      await postStarted.promise;
      // TeamHub DB has committed target_residency="suspended"!
      expect(h.storedContexts.get(agKey)?.target_residency).toBe("suspended");

      // Ordinary Inbox B commits while POST suspended response is still in flight.
      h.enqueueRun(
        agKey,
        `run-b-${suffix}`,
        `msg-b-${suffix}`,
        `Ordinary Inbox B during POST suspended (${subcase}) [msg-b-${suffix}]`,
        {
          inputMode: "inbox",
          sourceInboxId: `room-b-${suffix}`,
          sourceInboxIds: [`room-b-${suffix}`],
        },
      );
      if (subcase === "ready_during_post") {
        await h.sendDiagnostics(
          makeDiagnostics({ codexReady: true, antigravityStatus: "ready" }),
        );
      } else if (subcase === "input_wake_during_post") {
        h.application.runWakes!.wake(agKey, "queued");
        await h.sendDiagnostics(
          makeDiagnostics({ codexReady: true, antigravityStatus: "ready" }),
        );
      }
      await flushIO(4);

      // Release POST suspended response.
      postGate.resolve();
      if (subcase === "post_write_workstate_503") {
        await waitUntil(
          () => postWrite503Injected,
          "post-write getWorkState threw single 503",
        );
        await flushIO(4);
        await h.sendDiagnostics(
          makeDiagnostics({ codexReady: true, antigravityStatus: "ready" }),
        );
      }

      // Advance at most 5s (strictly < 15s, well before 30s fallback scan!):
      // B MUST compensate back to active and complete exact-once!
      await vi.advanceTimersByTimeAsync(5_000);
      await waitUntil(
        () =>
          h.finishedRuns.some(
            (r) =>
              r.runId === `run-b-${suffix}` && r.terminal.type === "succeeded",
          ),
        `${subcase}: B compensated back to active and succeeded without stranding in suspended`,
      );
      expect(h.storedContexts.get(agKey)?.target_residency).toBe("active");
      expect(h.runStatusCounts()).toEqual({
        queued: 0,
        running: 0,
        succeeded: 1,
        failed: 1,
        canceled: 0,
      });

      await h.cleanup();
      cleanups.pop();
      vi.useRealTimers();
    }
  });

  it("Round 7 P2-3: pinned pre-beforeWrite revision aborts exhaustion suspend when trusted B advances rev and refreshes cache during beforeWrite", async () => {
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "Date", "performance"],
    });
    const agRef = refOf("agent-ag-r7-p2-3", "room-ag-r7-p2-3");
    const agKey = encodeExecutionContextRef(agRef);
    const beforeWriteStarted = deferredSignal();
    const beforeWriteGate = deferredSignal();
    let runAFinished = false;
    let interceptedBeforeWrite = false;
    let revBeforeTrustedB = "";

    const h = await createIsolatedHarness(
      [
        {
          agentId: "agent-ag-r7-p2-3",
          roomId: "room-ag-r7-p2-3",
          runtimeType: "antigravity",
          model: ANTIGRAVITY_MODEL,
          initialResidency: "active",
          queuedRunId: "run-a-r7-p2-3",
        },
      ],
      {
        initialAntigravityStatus: "error",
        onFinishRun: async (body, execute) => {
          const res = await execute();
          if (body.run_id === "run-a-r7-p2-3") runAFinished = true;
          return res;
        },
        onGetWorkState: async (contextKey, execute) => {
          const result = await execute();
          if (
            contextKey === agKey &&
            runAFinished &&
            !result.has_pending_work &&
            !interceptedBeforeWrite
          ) {
            // Pause inside beforeWrite AFTER it read empty work-state!
            interceptedBeforeWrite = true;
            revBeforeTrustedB = h.storedContexts.get(agKey)!.state_revision;
            beforeWriteStarted.resolve();
            await beforeWriteGate.promise;
          }
          return result;
        },
      },
    );
    cleanups.push(async () => {
      beforeWriteGate.resolve();
      await h.cleanup();
    });

    await h.application.startRuntimeState();
    await h.application.agentManager.restore();

    for (let elapsed = 0; elapsed < 750_000; elapsed += 30_000) {
      await vi.advanceTimersByTimeAsync(30_000);
      await h.sendHeartbeat();
    }
    await beforeWriteStarted.promise;

    // Trusted B commits on TeamHub (advancing revision + next_input_sequence)
    // and refreshes store cache while beforeWrite is paused!
    h.enqueueRun(
      agKey,
      "run-trusted-b-r7-p2-3",
      "msg-trusted-b-r7-p2-3",
      "Trusted B during beforeWrite [msg-trusted-b-r7-p2-3]",
      { inputMode: "trusted_turn" },
    );
    const revAfterTrustedB = h.storedContexts.get(agKey)!.state_revision;
    expect(BigInt(revAfterTrustedB)).toBeGreaterThan(BigInt(revBeforeTrustedB));
    await h.application.refreshRuntimeContext(agKey);
    await flushIO(4);

    // Release beforeWrite -> context-store MUST detect revision drift from its
    // pinned pre-beforeWrite revision and abort WITHOUT ever sending POST suspended!
    beforeWriteGate.resolve();
    await flushIO(8);

    const suspendWrites = h.residencyWrites.filter(
      (w) => w.contextKey === agKey && w.targetResidency === "suspended",
    );
    expect(suspendWrites).toEqual([]);
    expect(h.storedContexts.get(agKey)?.target_residency).toBe("active");
    expect(
      BigInt(h.storedContexts.get(agKey)!.state_revision),
    ).toBeGreaterThanOrEqual(BigInt(revAfterTrustedB));

    // Sole ready executes Trusted B exact-once!
    await h.sendDiagnostics(
      makeDiagnostics({ codexReady: true, antigravityStatus: "ready" }),
    );
    await waitUntil(
      () =>
        h.finishedRuns.some(
          (r) =>
            r.runId === "run-trusted-b-r7-p2-3" &&
            r.terminal.type === "succeeded",
        ),
      "Trusted B succeeded after drifted suspend was aborted",
    );
    expect(h.runStatusCounts()).toEqual({
      queued: 0,
      running: 0,
      succeeded: 1,
      failed: 1,
      canceled: 0,
    });
  });

  it("Round 7 P2-4: unified Dekker suspend barrier prevents restart_restore and room_presence MCP rollback from stranding ordinary Inbox B arriving during blocked POST suspended (with and without wake)", async () => {
    const cases = [
      { prepSource: "restart_restore", deliverWake: true },
      { prepSource: "restart_restore", deliverWake: false },
      { prepSource: "room_presence", deliverWake: true },
      { prepSource: "room_presence", deliverWake: false },
    ] as const;

    for (const tc of cases) {
      vi.useFakeTimers({
        toFake: ["setTimeout", "clearTimeout", "Date", "performance"],
      });
      const suffix = `r7-p2-4-${tc.prepSource}-${tc.deliverWake ? "wake" : "lost"}`;
      const codexRef = refOf(`agent-codex-${suffix}`, `room-codex-${suffix}`);
      const codexKey = encodeExecutionContextRef(codexRef);
      const postStarted = deferredSignal();
      const postGate = deferredSignal();
      let mcpCalls = 0;
      let interceptedRollbackPost = false;

      const h = await createIsolatedHarness(
        [
          {
            agentId: `agent-codex-${suffix}`,
            roomId: `room-codex-${suffix}`,
            runtimeType: "codex",
            model: "codex-default",
            initialResidency: "suspended",
          },
        ],
        {
          mcpContextResolver: {
            resolve: async () => {
              mcpCalls += 1;
              if (mcpCalls === 1) {
                throw new TeamHubMcpContextResolverError(
                  "resolver_unavailable",
                );
              }
              return {};
            },
          },
          onSetContextResidency: async (body, execute) => {
            if (
              body.context_key === codexKey &&
              body.target_residency === "suspended" &&
              !interceptedRollbackPost
            ) {
              interceptedRollbackPost = true;
              const result = await execute(); // Rollback POST suspended commits 200 OK!
              postStarted.resolve();
              await postGate.promise;
              return result;
            }
            return execute();
          },
        },
      );
      const restoreController = new AbortController();
      cleanups.push(async () => {
        postGate.resolve();
        restoreController.abort();
        await h.cleanup();
      });

      await h.application.startRuntimeState();
      await h.application.agentManager.restore();
      let restorePromise: Promise<void> | undefined;
      if (tc.prepSource === "restart_restore") {
        restorePromise = h.application.restoreRecentlyUsedRuntimeContexts(
          restoreController.signal,
        );
      } else {
        h.application.prepareRuntimeContextForPresence(codexKey);
      }

      await postStarted.promise;
      expect(h.storedContexts.get(codexKey)?.target_residency).toBe(
        "suspended",
      );

      // Ordinary Inbox B commits while rollback POST suspended is in flight.
      h.enqueueRun(
        codexKey,
        `run-b-${suffix}`,
        `msg-b-${suffix}`,
        `Ordinary Inbox B during ${suffix} [msg-b-${suffix}]`,
        {
          inputMode: "inbox",
          sourceInboxId: `room-codex-${suffix}`,
          sourceInboxIds: [`room-codex-${suffix}`],
        },
      );
      if (tc.deliverWake) {
        h.application.runWakes!.wake(codexKey, "queued");
      }
      await flushIO(4);

      // Release rollback POST suspended -> unified Dekker barrier MUST
      // compensate back to `active` and execute B well within 5s!
      postGate.resolve();
      await restorePromise;
      await vi.advanceTimersByTimeAsync(2_000);
      await waitUntil(
        () =>
          h.finishedRuns.some(
            (r) =>
              r.runId === `run-b-${suffix}` && r.terminal.type === "succeeded",
          ),
        `${suffix}: ordinary Inbox B compensated back to active and succeeded within 5s`,
      );
      expect(h.storedContexts.get(codexKey)?.target_residency).toBe("active");
      expect(h.runStatusCounts()).toEqual({
        queued: 0,
        running: 0,
        succeeded: 1,
        failed: 0,
        canceled: 0,
      });

      await h.cleanup();
      cleanups.pop();
      vi.useRealTimers();
    }
  });
});
