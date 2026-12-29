import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import {
  formatRuntimeFailureDetail,
  formatRuntimeFailureDiagnostics,
  RuntimeExecutionError,
} from "../../../src/agent/executor/provider.js";
import { RunnerOperationState } from "../../../src/agent/runner-gateway/runner-operation.js";
import { parseDaemonToAgentEnvelope } from "@linger/wire-contracts/runner-gateway/validator";
import { setAgentLogOptions } from "../../../src/agent/observability/agent-log.js";

afterEach(() => {
  vi.unstubAllEnvs();
  setAgentLogOptions();
  vi.restoreAllMocks();
});

const fixture = parseDaemonToAgentEnvelope(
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
if (fixture.type !== "operation.failed")
  throw new Error("Expected failure fixture");

it.each([undefined, fixture.error.diagnostics, { signal: "SIGTERM" }])(
  "retains failure diagnostics through metadata logging: %j",
  async (diagnostics) => {
    vi.stubEnv("AGENT_LOG_LEVEL", "error");
    setAgentLogOptions({ format: "json" });
    const output = vi.spyOn(console, "error").mockImplementation(() => {});
    const ids = [
      "start-diag",
      fixture.operation_id,
      fixture.execution_lease_id,
    ];
    const operation = new RunnerOperationState({
      target: {
        tenantId: fixture.tenant_id,
        runnerId: fixture.runner_id,
        agentId: fixture.agent_id,
        executionContextKey: fixture.execution_context_key,
        runtimeInstanceId: fixture.runtime_instance_id,
        contextViewRef: fixture.context_view_ref,
        workspaceGrantId: fixture.workspace_grant_id,
        request: {
          kind: "run.start",
          runtime: { type: "codex" },
          session: { threadId: "missing" },
          session_options: {
            thread_name: "Test",
          },
          input: { type: "text", text: "hello" },
          run_context: { execution_run_ref: "run-1", source_inbox_ids: [] },
          run_resources: { mcp_servers: [] },
        },
      },
      connectionEpoch: fixture.connection_epoch,
      runnerRevision: fixture.runner_revision,
      createId: () => ids.shift() ?? randomUUID(),
      runtimeAssignment: {
        registrationId: fixture.registration_id,
        assignmentRevision: fixture.assignment_revision,
      },
      send: async () => {},
      cancelTimeoutMs: 1000,
    });
    const failure = fixture.error.failure;
    const envelope = parseDaemonToAgentEnvelope({
      ...fixture,
      error: { ...fixture.error, message: "codex process exited", diagnostics },
    });
    if (envelope.type !== "operation.failed")
      throw new Error("Unexpected envelope");
    const outcome = operation.handle().result.catch((error) => error);
    const { error: _failure, stage: _stage, ...identity } = fixture;
    const accepted = parseDaemonToAgentEnvelope({
      ...identity,
      type: "operation.accepted",
      command_id: operation.start.command_id,
      seq: 1,
      runner_pid: 123,
    });
    if (accepted.type !== "operation.accepted")
      throw new Error("Expected accepted");
    await operation.receive(accepted);
    await operation.receive(envelope);
    const error = await outcome;
    expect(error).toBeInstanceOf(RuntimeExecutionError);
    const expectedDetail = formatRuntimeFailureDiagnostics(diagnostics);
    expect(error.failure).toEqual({
      ...failure,
      ...(expectedDetail ? { detail: expectedDetail } : {}),
    });
    expect(error.diagnostics).toEqual(diagnostics);
    await operation.receive(envelope); // Duplicate delivery must not duplicate the failure event.
    const entries = output.mock.calls
      .map(([line]) => JSON.parse(String(line)))
      .filter((row) => row.event === "runner.operation.failed");
    expect(entries).toEqual([
      expect.objectContaining({
        operationId: operation.start.operation_id,
        agentId: fixture.agent_id,
        computerId: fixture.runner_id,
        errorCode: fixture.error.code,
        errorMessage: "codex process exited",
        ...(diagnostics ?? {}),
        failureCode: failure?.code,
        runtimeType: "codex",
      }),
    ]);
    expect(entries[0].errorMessage).toBe("codex process exited");
  },
);

it("redacts secrets and home paths cleanly via sensitive-text", () => {
  const detail = formatRuntimeFailureDetail(
    "\n\u26a0 FAILED_PRECONDITION (code 400): User location is not supported for the API use. File /Users/alice/work/run.log Authorization: Bearer sk-secret1234567890abcdefghij\n",
  );
  expect(detail).toBe(
    "\u26a0 FAILED_PRECONDITION (code 400): User location is not supported for the API use. File ~/work/run.log Authorization: Bearer [Redacted]",
  );
  expect(
    formatRuntimeFailureDetail(
      "Authorization: CustomScheme secret-val\nCookie: a=1; session=secret\nSet-Cookie: sid=xyz; HttpOnly",
    ),
  ).toBe("Authorization: [Redacted] Cookie: [Redacted] Set-Cookie: [Redacted]");
  expect(formatRuntimeFailureDetail("   \n\t  ")).toBeUndefined();
});

it("strips whitespace-only or control-only Daemon failure.detail instead of forwarding it", async () => {
  const operation = new RunnerOperationState({
    target: {
      tenantId: fixture.tenant_id,
      runnerId: fixture.runner_id,
      agentId: fixture.agent_id,
      executionContextKey: fixture.execution_context_key,
      runtimeInstanceId: fixture.runtime_instance_id,
      contextViewRef: fixture.context_view_ref,
      workspaceGrantId: fixture.workspace_grant_id,
      request: {
        kind: "run.start",
        runtime: { type: "codex" },
        session: { threadId: "missing" },
        session_options: { thread_name: "Test" },
        input: { type: "text", text: "hello" },
        run_context: { execution_run_ref: "run-3", source_inbox_ids: [] },
        run_resources: { mcp_servers: [] },
      },
    },
    connectionEpoch: fixture.connection_epoch,
    runnerRevision: fixture.runner_revision,
    createId: () => randomUUID(),
    runtimeAssignment: {
      registrationId: fixture.registration_id,
      assignmentRevision: fixture.assignment_revision,
    },
    send: async () => {},
    cancelTimeoutMs: 1000,
  });
  const outcome = operation.handle().result.catch((error) => error);
  const { error: _failure, stage: _stage, ...identity } = fixture;
  const accepted = parseDaemonToAgentEnvelope({
    ...identity,
    operation_id: operation.start.operation_id,
    execution_lease_id: operation.start.execution_lease_id,
    type: "operation.accepted",
    command_id: operation.start.command_id,
    seq: 1,
    runner_pid: 123,
  });
  const failed = parseDaemonToAgentEnvelope({
    ...fixture,
    operation_id: operation.start.operation_id,
    execution_lease_id: operation.start.execution_lease_id,
    error: {
      ...fixture.error,
      failure: {
        code: "execution_failed",
        runtime_type: "codex",
        detail: "   \n\t  ",
      },
    },
  });
  if (
    accepted.type !== "operation.accepted" ||
    failed.type !== "operation.failed"
  )
    throw new Error("Unexpected envelopes");
  await operation.receive(accepted);
  await operation.receive(failed);
  const error = await outcome;
  expect(error).toBeInstanceOf(RuntimeExecutionError);
  expect(error.failure).toEqual({
    code: "execution_failed",
    runtime_type: "codex",
  });
  expect("detail" in error.failure).toBe(false);
});

it("keeps Daemon-supplied failure.detail without re-appending diagnostics", async () => {
  const operation = new RunnerOperationState({
    target: {
      tenantId: fixture.tenant_id,
      runnerId: fixture.runner_id,
      agentId: fixture.agent_id,
      executionContextKey: fixture.execution_context_key,
      runtimeInstanceId: fixture.runtime_instance_id,
      contextViewRef: fixture.context_view_ref,
      workspaceGrantId: fixture.workspace_grant_id,
      request: {
        kind: "run.start",
        runtime: { type: "codex" },
        session: { threadId: "missing" },
        session_options: { thread_name: "Test" },
        input: { type: "text", text: "hello" },
        run_context: { execution_run_ref: "run-2", source_inbox_ids: [] },
        run_resources: { mcp_servers: [] },
      },
    },
    connectionEpoch: fixture.connection_epoch,
    runnerRevision: fixture.runner_revision,
    createId: () => randomUUID(),
    runtimeAssignment: {
      registrationId: fixture.registration_id,
      assignmentRevision: fixture.assignment_revision,
    },
    send: async () => {},
    cancelTimeoutMs: 1000,
  });
  const outcome = operation.handle().result.catch((error) => error);
  const { error: _failure, stage: _stage, ...identity } = fixture;
  const accepted = parseDaemonToAgentEnvelope({
    ...identity,
    operation_id: operation.start.operation_id,
    execution_lease_id: operation.start.execution_lease_id,
    type: "operation.accepted",
    command_id: operation.start.command_id,
    seq: 1,
    runner_pid: 123,
  });
  const failed = parseDaemonToAgentEnvelope({
    ...fixture,
    operation_id: operation.start.operation_id,
    execution_lease_id: operation.start.execution_lease_id,
    error: {
      ...fixture.error,
      failure: {
        code: "rate_limited",
        runtime_type: "codex",
        detail: "Quota exceeded (HTTP 429)",
      },
    },
  });
  if (
    accepted.type !== "operation.accepted" ||
    failed.type !== "operation.failed"
  )
    throw new Error("Unexpected envelopes");
  await operation.receive(accepted);
  await operation.receive(failed);
  const error = await outcome;
  expect(error).toBeInstanceOf(RuntimeExecutionError);
  expect(error.failure.detail).toBe("Quota exceeded (HTTP 429)");
});

it("does not deadlock when abandoning an Operation whose event queue is full under backpressure", async () => {
  const operation = new RunnerOperationState({
    target: {
      tenantId: fixture.tenant_id,
      runnerId: fixture.runner_id,
      agentId: fixture.agent_id,
      executionContextKey: fixture.execution_context_key,
      runtimeInstanceId: fixture.runtime_instance_id,
      contextViewRef: fixture.context_view_ref,
      workspaceGrantId: fixture.workspace_grant_id,
      request: {
        kind: "run.start",
        runtime: { type: "codex" },
        session: { threadId: "thread-bp" },
        session_options: { thread_name: "Backpressure" },
        input: { type: "text", text: "hello" },
        run_context: { execution_run_ref: "run-bp", source_inbox_ids: [] },
        run_resources: { mcp_servers: [] },
      },
    },
    connectionEpoch: fixture.connection_epoch,
    runnerRevision: fixture.runner_revision,
    createId: () => randomUUID(),
    runtimeAssignment: {
      registrationId: fixture.registration_id,
      assignmentRevision: fixture.assignment_revision,
    },
    send: async () => {},
    cancelTimeoutMs: 500,
  });
  const outcome = operation.handle().result.catch((error) => error);
  const { error: _failure, stage: _stage, ...identity } = fixture;
  const accepted = parseDaemonToAgentEnvelope({
    ...identity,
    operation_id: operation.start.operation_id,
    execution_lease_id: operation.start.execution_lease_id,
    type: "operation.accepted",
    command_id: operation.start.command_id,
    seq: 1,
    runner_pid: 123,
  });
  if (accepted.type !== "operation.accepted") throw new Error("Unexpected");
  await operation.receive(accepted);

  // Fill the 64-item AsyncValueQueue without pulling operation.handle().events.
  for (let seq = 2; seq <= 65; seq += 1) {
    const evt = parseDaemonToAgentEnvelope({
      ...identity,
      operation_id: operation.start.operation_id,
      execution_lease_id: operation.start.execution_lease_id,
      type: "operation.event",
      seq,
      event: {
        type: "message.delta",
        message_id: "msg-bp",
        delta: `chunk-${seq}`,
      },
    });
    if (evt.type !== "operation.event") throw new Error("Unexpected");
    await operation.receive(evt);
  }
  // 65th event blocks on AsyncValueQueue backpressure inside #serialize.
  const blockedEvt = parseDaemonToAgentEnvelope({
    ...identity,
    operation_id: operation.start.operation_id,
    execution_lease_id: operation.start.execution_lease_id,
    type: "operation.event",
    seq: 66,
    event: {
      type: "message.delta",
      message_id: "msg-bp",
      delta: "blocked-chunk",
    },
  });
  if (blockedEvt.type !== "operation.event") throw new Error("Unexpected");
  const blockedReceive = operation.receive(blockedEvt);

  // Abandoning must unblock #serialize and resolve promptly without deadlock.
  await operation.abandon("revoked", "Agent moved");
  await blockedReceive;
  const err = await outcome;
  expect(err).toBeInstanceOf(Error);
});

it("preserves quota_resets_at and profile_id on rate_limited failures", async () => {
  const operation = new RunnerOperationState({
    target: {
      tenantId: fixture.tenant_id,
      runnerId: fixture.runner_id,
      agentId: fixture.agent_id,
      executionContextKey: fixture.execution_context_key,
      runtimeInstanceId: fixture.runtime_instance_id,
      contextViewRef: fixture.context_view_ref,
      workspaceGrantId: fixture.workspace_grant_id,
      request: {
        kind: "run.start",
        runtime: { type: "claude" },
        session: { threadId: "missing" },
        session_options: { thread_name: "Test" },
        input: { type: "text", text: "hello" },
        run_context: { execution_run_ref: "run-quota", source_inbox_ids: [] },
        run_resources: { mcp_servers: [] },
      },
    },
    connectionEpoch: fixture.connection_epoch,
    runnerRevision: fixture.runner_revision,
    createId: () => randomUUID(),
    runtimeAssignment: {
      registrationId: fixture.registration_id,
      assignmentRevision: fixture.assignment_revision,
    },
    send: async () => {},
    cancelTimeoutMs: 1000,
  });
  const outcome = operation.handle().result.catch((error) => error);
  const { error: _failure, stage: _stage, ...identity } = fixture;
  const accepted = parseDaemonToAgentEnvelope({
    ...identity,
    runtime_type: "claude",
    operation_id: operation.start.operation_id,
    execution_lease_id: operation.start.execution_lease_id,
    type: "operation.accepted",
    command_id: operation.start.command_id,
    seq: 1,
    runner_pid: 123,
  });
  const failed = parseDaemonToAgentEnvelope({
    ...fixture,
    runtime_type: "claude",
    operation_id: operation.start.operation_id,
    execution_lease_id: operation.start.execution_lease_id,
    error: {
      ...fixture.error,
      failure: {
        code: "rate_limited",
        runtime_type: "claude",
        detail: "Claude subscription quota resets at 2026-12-04T20:00:00Z",
        quota_resets_at: "2026-12-04T20:00:00Z",
        profile_id: "subacct_work_1",
      },
    },
  });
  if (
    accepted.type !== "operation.accepted" ||
    failed.type !== "operation.failed"
  )
    throw new Error("Unexpected envelopes");
  await operation.receive(accepted);
  await operation.receive(failed);
  const error = await outcome;
  expect(error).toBeInstanceOf(RuntimeExecutionError);
  expect(error.failure).toEqual({
    code: "rate_limited",
    runtime_type: "claude",
    detail: "Claude subscription quota resets at 2026-12-04T20:00:00Z",
    quota_resets_at: "2026-12-04T20:00:00Z",
    profile_id: "subacct_work_1",
  });
});

it("preserves account_email and executable_override metadata on Antigravity rate_limited failures", async () => {
  const operation = new RunnerOperationState({
    target: {
      tenantId: fixture.tenant_id,
      runnerId: fixture.runner_id,
      agentId: fixture.agent_id,
      executionContextKey: fixture.execution_context_key,
      runtimeInstanceId: fixture.runtime_instance_id,
      contextViewRef: fixture.context_view_ref,
      workspaceGrantId: fixture.workspace_grant_id,
      request: {
        kind: "run.start",
        runtime: { type: "antigravity" },
        session: { threadId: "missing" },
        session_options: { thread_name: "Test" },
        input: { type: "text", text: "hello" },
        run_context: {
          execution_run_ref: "run-agy-quota",
          source_inbox_ids: [],
        },
        run_resources: { mcp_servers: [] },
      },
    },
    connectionEpoch: fixture.connection_epoch,
    runnerRevision: fixture.runner_revision,
    createId: () => randomUUID(),
    runtimeAssignment: {
      registrationId: fixture.registration_id,
      assignmentRevision: fixture.assignment_revision,
    },
    send: async () => {},
    cancelTimeoutMs: 1000,
  });
  const outcome = operation.handle().result.catch((error) => error);
  const { error: _failure, stage: _stage, ...identity } = fixture;
  const accepted = parseDaemonToAgentEnvelope({
    ...identity,
    runtime_type: "antigravity",
    operation_id: operation.start.operation_id,
    execution_lease_id: operation.start.execution_lease_id,
    type: "operation.accepted",
    command_id: operation.start.command_id,
    seq: 1,
    runner_pid: 456,
  });
  const failed = parseDaemonToAgentEnvelope({
    ...fixture,
    runtime_type: "antigravity",
    operation_id: operation.start.operation_id,
    execution_lease_id: operation.start.execution_lease_id,
    error: {
      ...fixture.error,
      failure: {
        code: "rate_limited",
        runtime_type: "antigravity",
        runtime_version: "1.5.16",
        detail: "Antigravity quota resets at 2026-12-20T01:10:23Z",
        quota_resets_at: "2026-12-20T01:10:23Z",
        account_email: "oldwinter9@gmail.com",
        executable_override: "~/.lingerx/tools/agy-locked",
        executable_override_source: "env",
      },
    },
  });
  if (
    accepted.type !== "operation.accepted" ||
    failed.type !== "operation.failed"
  )
    throw new Error("Unexpected envelopes");
  await operation.receive(accepted);
  await operation.receive(failed);
  const error = await outcome;
  expect(error).toBeInstanceOf(RuntimeExecutionError);
  expect(error.failure).toEqual({
    code: "rate_limited",
    runtime_type: "antigravity",
    runtime_version: "1.5.16",
    detail: "Antigravity quota resets at 2026-12-20T01:10:23Z",
    quota_resets_at: "2026-12-20T01:10:23Z",
    account_email: "oldwinter9@gmail.com",
    executable_override: "~/.lingerx/tools/agy-locked",
    executable_override_source: "env",
  });
});

it("logs whitelist-only pre-admission failureDetail in metadata mode while omitting free-form details", async () => {
  vi.stubEnv("AGENT_LOG_LEVEL", "error");
  setAgentLogOptions({ format: "json", content: "metadata" });
  const output = vi.spyOn(console, "error").mockImplementation(() => {});

  const runCase = async (
    detail: string,
    runRef: string,
    preAdmission: boolean,
    envelopeCode = "RUNTIME_EXECUTION_FAILED",
  ) => {
    const operation = new RunnerOperationState({
      target: {
        tenantId: fixture.tenant_id,
        runnerId: fixture.runner_id,
        agentId: fixture.agent_id,
        executionContextKey: fixture.execution_context_key,
        runtimeInstanceId: fixture.runtime_instance_id,
        contextViewRef: fixture.context_view_ref,
        workspaceGrantId: fixture.workspace_grant_id,
        request: {
          kind: "run.start",
          runtime: { type: "pi" },
          session: {
            provider: "pi",
            sessionId: "s-1",
            lingerMaterialized: true,
          },
          session_options: { thread_name: "Test" },
          input: { type: "text", text: "hello" },
          run_context: { execution_run_ref: runRef, source_inbox_ids: [] },
          run_resources: { mcp_servers: [] },
        },
      },
      connectionEpoch: fixture.connection_epoch,
      runnerRevision: fixture.runner_revision,
      createId: () => randomUUID(),
      runtimeAssignment: {
        registrationId: fixture.registration_id,
        assignmentRevision: fixture.assignment_revision,
      },
      send: async () => {},
      cancelTimeoutMs: 1000,
    });
    const outcome = operation.handle().result.catch((error) => error);
    const { error: _failure, stage: _stage, ...identity } = fixture;
    if (!preAdmission) {
      const accepted = parseDaemonToAgentEnvelope({
        ...identity,
        runtime_type: "pi",
        operation_id: operation.start.operation_id,
        execution_lease_id: operation.start.execution_lease_id,
        type: "operation.accepted",
        command_id: operation.start.command_id,
        seq: 1,
        runner_pid: 123,
      });
      if (accepted.type !== "operation.accepted")
        throw new Error("Unexpected envelope");
      await operation.receive(accepted);
    }
    const failed = parseDaemonToAgentEnvelope({
      ...fixture,
      runtime_type: "pi",
      operation_id: operation.start.operation_id,
      execution_lease_id: operation.start.execution_lease_id,
      seq: preAdmission ? 1 : 2,
      error: {
        code: envelopeCode,
        message: "TeamHub CLI configuration path is invalid: access is denied",
        retryable: false,
        failure: {
          code: "execution_failed",
          runtime_type: "pi",
          runtime_version: "1.5.2",
          detail,
        },
      },
    });
    if (failed.type !== "operation.failed")
      throw new Error("Unexpected envelope");
    await operation.receive(failed);
    await outcome;
  };

  const preAdmissionDetail =
    "stage=operation_resolve; code=RUNTIME_EXECUTION_FAILED; reason=permission_denied";
  await runCase(preAdmissionDetail, "run-pre-admit", true);
  await runCase(preAdmissionDetail, "run-post-admit-canonical", false);
  await runCase("reason=timeout", "run-pre-admit-single-field", true);
  await runCase(
    "stage=unknown_stage; code=UNKNOWN_CODE; reason=bogus_reason",
    "run-pre-admit-unknown-tokens",
    true,
  );
  await runCase("Provider stderr: private user message", "run-freeform", false);
  const contextDetail =
    "stage=context_view; code=CONTEXT_VIEW_FAILED; reason=context_conflict";
  await runCase(contextDetail, "run-context", true, "CONTEXT_VIEW_FAILED");
  await runCase(contextDetail, "run-conflicting-code", true);
  await runCase(
    "stage=context_view; code=RUNTIME_EXECUTION_FAILED; reason=permission_denied",
    "run-invalid-context-code",
    true,
  );
  await runCase(
    "stage=operation_resolve; code=CONTEXT_VIEW_FAILED; reason=permission_denied",
    "run-invalid-resolve-code",
    true,
    "CONTEXT_VIEW_FAILED",
  );

  const entries = output.mock.calls
    .map(([line]) => JSON.parse(String(line)))
    .filter((row) => row.event === "runner.operation.failed");

  expect(entries).toHaveLength(9);
  expect(entries[0]).toMatchObject({
    runId: "run-pre-admit",
    failureCode: "execution_failed",
    failureDetail: preAdmissionDetail,
  });
  expect(entries[0]).not.toHaveProperty("errorMessage");
  expect(entries[1]).toMatchObject({
    runId: "run-post-admit-canonical",
    failureCode: "execution_failed",
  });
  expect(entries[1]).not.toHaveProperty("failureDetail");
  expect(entries[2]).toMatchObject({
    runId: "run-pre-admit-single-field",
    failureCode: "execution_failed",
  });
  expect(entries[2]).not.toHaveProperty("failureDetail");
  expect(entries[3]).toMatchObject({
    runId: "run-pre-admit-unknown-tokens",
    failureCode: "execution_failed",
  });
  expect(entries[3]).not.toHaveProperty("failureDetail");
  expect(entries[4]).toMatchObject({
    runId: "run-freeform",
    failureCode: "execution_failed",
  });
  expect(entries[4]).not.toHaveProperty("failureDetail");
  expect(entries[5]).toMatchObject({
    runId: "run-context",
    failureDetail: contextDetail,
  });
  expect(entries.slice(6).map((row) => row.runId)).toEqual([
    "run-conflicting-code",
    "run-invalid-context-code",
    "run-invalid-resolve-code",
  ]);
  for (const entry of entries.slice(6)) {
    expect(entry).not.toHaveProperty("failureDetail");
  }
});
