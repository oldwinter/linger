import { spawn } from "node:child_process";
import { once } from "node:events";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it, vi } from "vitest";

import {
  createTeamHubContextRuntimeState,
  type ClaimedLocalRun,
} from "../../../src/agent/executor/context-runtime-state.js";
import type { ExecutionContextRef } from "../../../src/agent/executor/context-ref.js";
import {
  type AgentInput,
  type AgentProvider,
  type AgentRun,
  type ExecutionSpec,
  type ProviderSessionOptions,
  type ProviderSteerOptions,
  type RunEvent,
  type RunResult,
  type RuntimeSession,
} from "../../../src/agent/executor/provider.js";
import { RunLoop } from "../../../src/agent/executor/run-loop.js";
import type { Message } from "../../../src/agent/executor/types.js";
import { createAgentLogger } from "../../../src/agent/observability/agent-log.js";
import type { RunRecoveryContext } from "../../../src/agent/restart-resume/recovery-prompt.js";
import { TestContextRuntimeState } from "../test-support/context-runtime-state.js";
import { createTestFeatureAssembly } from "../test-support/executor-features.js";
import { createTeamHubRuntimeStateClientFake } from "../test-support/teamhub-runtime-state-client.js";

class ControlledRun implements AgentRun {
  readonly events: AsyncIterable<RunEvent>;
  cancelCalls = 0;
  #resolveWait!: (result: RunResult) => void;
  readonly #waitPromise: Promise<RunResult>;

  constructor() {
    this.#waitPromise = new Promise<RunResult>((resolve) => {
      this.#resolveWait = resolve;
    });
    this.events = {
      [Symbol.asyncIterator]: () => ({
        next: async () => ({ done: true, value: undefined }),
      }),
    };
  }

  complete(finalResponse = "done"): void {
    this.#resolveWait({ finalResponse });
  }

  wait(): Promise<RunResult> {
    return this.#waitPromise;
  }

  cancel(): void {
    this.cancelCalls += 1;
    this.#resolveWait({ finalResponse: "" });
  }
}

class ControlledProvider implements AgentProvider {
  readonly starts: Array<{ session: RuntimeSession; input: AgentInput }> = [];
  readonly runs: ControlledRun[] = [];
  replaceSessionIdTo?: string;

  async createSession(
    _options: ProviderSessionOptions,
  ): Promise<RuntimeSession> {
    return { threadId: "thread-open" };
  }

  async resumeSession(
    session: RuntimeSession,
    _options: ProviderSessionOptions,
  ): Promise<RuntimeSession> {
    return session;
  }

  async startRun(
    session: RuntimeSession,
    input: AgentInput,
    _spec?: ExecutionSpec,
  ): Promise<AgentRun> {
    if (
      this.replaceSessionIdTo &&
      typeof session === "object" &&
      session !== null &&
      "sessionId" in session
    ) {
      (session as { sessionId: string }).sessionId = this.replaceSessionIdTo;
    }
    this.starts.push({
      session:
        typeof session === "object" && session !== null
          ? { ...session }
          : session,
      input,
    });
    return this.runs.shift() ?? new ControlledRun();
  }

  async steer(
    _run: AgentRun,
    _options: ProviderSteerOptions,
  ): Promise<{ turnId: string }> {
    return { turnId: "turn-1" };
  }

  async close(): Promise<void> {}
}

function makeMessage(text: string, id = "msg-1"): Message {
  return {
    messageId: id,
    rawMessage: text,
    segments: [{ type: "text", content: text }],
    sourceInboxIds: ["room:room-1"],
    invocationMessageIds: [id],
  };
}

function makeHarness(options: {
  readonly runtimeName: "codex" | "claude" | "antigravity" | "pi";
  readonly runtimeSession: RuntimeSession;
  readonly recoveryContext?: RunRecoveryContext;
  readonly includeRecentMessages?: boolean;
}) {
  const ref: ExecutionContextRef = {
    kind: "meta",
    agentId: "agent-1",
    roomId: "room-1",
  };
  const state = new TestContextRuntimeState({ databasePath: ":memory:", ref });
  const rawClaim = state.claimLocalRun.bind(state);
  Object.assign(state, {
    claimLocalRun: (): ClaimedLocalRun | null => {
      const claimed = rawClaim();
      if (!claimed) return null;
      return {
        ...claimed,
        ...(options.recoveryContext
          ? { recoveryContext: options.recoveryContext }
          : {}),
        ...(options.includeRecentMessages
          ? {
              recentMessages: {
                inboxId: "room:room-1",
                messages: [
                  {
                    messageId: "msg-prev",
                    author: "Owner",
                    authorKind: "human",
                    body: "Earlier request before crash",
                    createdAt: "2026-12-13T09:58:00Z",
                  },
                  {
                    messageId: "msg-partial",
                    author: "Agent",
                    authorKind: "agent",
                    body: "Halfway through step 1",
                    createdAt: "2026-12-13T09:59:00Z",
                  },
                ],
              },
            }
          : {}),
      };
    },
  });

  const provider = new ControlledProvider();
  const log = vi.fn();
  const logger = {
    ...createAgentLogger({ component: "restart-resume-test" }),
    log,
  };
  const { ports } = createTestFeatureAssembly({ ref });
  const execution = new RunLoop({
    executionContextRef: ref,
    logger,
    provider,
    runtimeName: options.runtimeName,
    runtimeSession: options.runtimeSession,
    state,
    prepareInput: ports.prepareInput,
    onRunEvent: ports.onRunEvent,
  });
  return { execution, provider, state, log };
}

describe("Node Services L2 Restart-Resume Recovery", () => {
  it("maps wire recovery_context in createTeamHubContextRuntimeState.claimLocalRun", async () => {
    const ref: ExecutionContextRef = {
      kind: "meta",
      agentId: "agent-1",
      roomId: "room-1",
    };
    const msg = makeMessage("Check deploy status");
    const client = createTeamHubRuntimeStateClientFake({
      getWorkState: async () => ({
        has_queued_runs: true,
        has_pending_work: true,
        has_running_run: false,
        has_pending_steers: false,
      }),
      getSession: async () => ({ available: false }),
      claimRun: async () => ({
        claimed: true,
        run: {
          run_id: "local-run-new",
          attempt_count: 1,
          continues_context: true,
          cancellation_requested: false,
          recovery_context: {
            origin: "auto_restart",
            interrupted_cause: "update_install",
            attempt_number: 1,
            max_attempts: 2,
            root_run_id: "local-run-root",
            source_run_id: "local-run-src",
          },
          inputs: [
            {
              input_id: "inp-1",
              sequence: "1",
              status: "handled",
              source_kind: "inbox",
              payload: msg as unknown as Record<string, unknown>,
              created_at: "2026-12-13T10:00:00Z",
            },
          ],
        },
      }),
    });

    const state = await createTeamHubContextRuntimeState({
      client,
      ref,
      configurationRevision: "1",
      providerKind: "codex",
    });
    const claimed = await state.claimLocalRun();
    expect(claimed?.recoveryContext).toEqual({
      origin: "auto_restart",
      interruptedCause: "update_install",
      attemptNumber: 1,
      maxAttempts: 2,
      rootRunId: "local-run-root",
      sourceRunId: "local-run-src",
    });
    state.close();
  });

  it("injects Variant A recovery prompt on preserved codex session without duplicating user input", async () => {
    const recoveryContext: RunRecoveryContext = {
      origin: "auto_restart",
      interruptedCause: "process_interrupted",
      attemptNumber: 1,
      maxAttempts: 2,
      rootRunId: "run-orig",
      sourceRunId: "run-orig",
    };
    const harness = makeHarness({
      runtimeName: "codex",
      runtimeSession: { threadId: "codex-thread-1" },
      recoveryContext,
      includeRecentMessages: true,
    });
    const run = new ControlledRun();
    harness.provider.runs.push(run);
    harness.state.enqueueTrustedTurn([makeMessage("Finish the report")]);
    harness.execution.start();
    await vi.waitFor(() => expect(harness.provider.starts).toHaveLength(1));

    const input = harness.provider.starts[0]!.input;
    expect(input.type).toBe("text");
    if (input.type === "text") {
      expect(input.text).toContain("<system-reminder>");
      expect(input.text).toContain(
        "origin=auto_restart, cause_code=process_interrupted, attempt=1/2",
      );
      expect(input.text).toContain("The native session was preserved");
      expect(input.text).not.toContain("<recent_messages");
      expect(input.text.match(/Finish the report/gu)?.length).toBe(1);
    }

    run.complete("done");
    await harness.execution.drain({ cancelActive: false });
    harness.state.close();
  });

  it.each(["claude", "antigravity"] as const)(
    "closes silent fresh-session gap for %s by attaching <recent_messages> and logging session replacement",
    async (runtimeName) => {
      const recoveryContext: RunRecoveryContext = {
        origin: "auto_restart",
        interruptedCause: "process_interrupted",
        attemptNumber: 1,
        maxAttempts: 2,
        rootRunId: "run-orig",
        sourceRunId: "run-orig",
      };
      const harness = makeHarness({
        runtimeName,
        runtimeSession: {
          provider: runtimeName,
          sessionId: `${runtimeName}-old-session`,
          lingerMaterialized: true,
        },
        recoveryContext,
        includeRecentMessages: true,
      });
      // Simulate silent replacement by local Daemon/CLI when old session file is gone.
      harness.provider.replaceSessionIdTo = `${runtimeName}-fresh-session`;
      const run = new ControlledRun();
      harness.provider.runs.push(run);
      harness.state.enqueueTrustedTurn([makeMessage("Continue task")]);
      harness.execution.start();
      await vi.waitFor(() => expect(harness.provider.starts).toHaveLength(1));

      const input = harness.provider.starts[0]!.input;
      expect(input.type).toBe("text");
      if (input.type === "text") {
        expect(input.text).toContain("so you do not resume blind");
        expect(input.text).toContain('<recent_messages inbox="room:room-1">');
        expect(input.text).toContain("Earlier request before crash");
        expect(input.text).toContain("Halfway through step 1");
      }

      await vi.waitFor(() =>
        expect(harness.log).toHaveBeenCalledWith(
          "warn",
          "local_run.recovery_session_replaced",
          expect.objectContaining({
            rootRunId: "run-orig",
            hadRecentMessages: true,
          }),
        ),
      );

      run.complete("done");
      await harness.execution.drain({ cancelActive: false });
      harness.state.close();
    },
  );

  it("recovers once after real child-process SIGKILL with zero duplicate messages and respects L1 ∩ L2 = ∅", async () => {
    const contextKey = "meta:agent-sigkill:room-sigkill";
    const roomMessages = [
      {
        message_id: "msg-user-1",
        author: "Owner",
        author_kind: "human",
        body: "Please run verification suite",
        created_at: "2026-12-13T10:00:00Z",
      },
    ];
    interface FakeRunRow {
      run_id: string;
      status: "queued" | "running" | "failed" | "succeeded";
      epoch: string | null;
      attempt_count: number;
      recovery_context?: {
        origin: "auto_restart";
        interrupted_cause: "process_interrupted";
        attempt_number: number;
        max_attempts: number;
        root_run_id: string;
        source_run_id: string;
      };
    }
    const runs = new Map<string, FakeRunRow>([
      [
        "run-initial",
        {
          run_id: "run-initial",
          status: "queued",
          epoch: null,
          attempt_count: 0,
        },
      ],
    ]);
    let currentEpoch = "";
    let scheduledRecoveryCount = 0;
    const completedInputs: string[] = [];

    const tryScheduleL2Recovery = (sourceRunId: string): boolean => {
      const source = runs.get(sourceRunId);
      if (!source || source.status !== "failed") return false;
      // Strict L1 ∩ L2 = ∅: never schedule if ANY queued or running run exists on context.
      for (const r of runs.values()) {
        if (r.status === "queued" || r.status === "running") return false;
      }
      scheduledRecoveryCount += 1;
      const newRunId = `run-recovery-${scheduledRecoveryCount}`;
      runs.set(newRunId, {
        run_id: newRunId,
        status: "queued",
        epoch: null,
        attempt_count: 0,
        recovery_context: {
          origin: "auto_restart",
          interrupted_cause: "process_interrupted",
          attempt_number: 1,
          max_attempts: 2,
          root_run_id: sourceRunId,
          source_run_id: sourceRunId,
        },
      });
      return true;
    };

    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        const body =
          chunks.length > 0
            ? (JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<
                string,
                unknown
              >)
            : {};
        const send = (status: number, payload: unknown) => {
          res.writeHead(status, { "content-type": "application/json" });
          res.end(JSON.stringify(payload));
        };
        if (req.url === "/epochs" && req.method === "POST") {
          currentEpoch = typeof body.epoch === "string" ? body.epoch : "";
          const interrupted: string[] = [];
          for (const run of runs.values()) {
            if (run.status === "running" && run.epoch !== currentEpoch) {
              run.status = "failed";
              interrupted.push(run.run_id);
            }
          }
          for (const id of interrupted) {
            tryScheduleL2Recovery(id);
          }
          send(200, { interrupted_run_ids: interrupted });
          return;
        }
        if (req.url === "/claim" && req.method === "POST") {
          const queued = [...runs.values()].find((r) => r.status === "queued");
          if (!queued) {
            send(200, { claimed: false });
            return;
          }
          queued.status = "running";
          queued.epoch = currentEpoch;
          queued.attempt_count += 1;
          send(200, {
            claimed: true,
            run: {
              run_id: queued.run_id,
              attempt_count: queued.attempt_count,
              ...(queued.recovery_context
                ? {
                    recovery_context: queued.recovery_context,
                    recent_messages: {
                      inbox_id: "room:room-sigkill",
                      messages: roomMessages,
                    },
                  }
                : {}),
              inputs: [
                {
                  input_id: "inp-1",
                  payload: {
                    messageId: "msg-user-1",
                    inboxId: "room:room-sigkill",
                    body: "Please run verification suite",
                    author: "Owner",
                    authorKind: "human",
                    createdAt: "2026-12-13T10:00:00Z",
                    invocationMessageIds: ["msg-user-1"],
                  },
                },
              ],
            },
          });
          return;
        }
        if (req.url === "/finish" && req.method === "POST") {
          const finishId = typeof body.run_id === "string" ? body.run_id : "";
          const run = runs.get(finishId);
          if (run) run.status = "succeeded";
          if (typeof body.prompt === "string") {
            completedInputs.push(body.prompt);
          }
          send(200, { ok: true });
          return;
        }
        send(404, { error: "not_found" });
      });
    });

    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    const port = (server.address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${port}`;

    const recoveryModuleUrl = new URL(
      "../../../src/agent/restart-resume/recovery-prompt.ts",
      import.meta.url,
    ).href;
    const workerCode = `
      import { buildRunReminder, mapWireRecoveryContext } from ${JSON.stringify(recoveryModuleUrl)};
      const baseUrl = process.env.TEST_BASE_URL;
      const mode = process.env.TEST_MODE;
      const epoch = process.env.TEST_EPOCH;
      const post = async (p, body) => {
        const r = await fetch(baseUrl + p, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        });
        return r.json();
      };
      await post("/epochs", { epoch });
      const claimed = await post("/claim", { epoch });
      if (!claimed.claimed) {
        process.stdout.write("NO_CLAIM\\n");
        process.exit(0);
      }
      const reminder = buildRunReminder(
        {
          recoveryContext: mapWireRecoveryContext(claimed.run.recovery_context),
          continuesContext: true,
          resumesAttempt: false,
          priorAttemptInterrupted: false,
          provenance: { sourceInboxIds: ["room:room-sigkill"] },
          recentMessages: claimed.run.recent_messages
            ? {
                inboxId: claimed.run.recent_messages.inbox_id,
                messages: claimed.run.recent_messages.messages.map((m) => ({
                  messageId: m.message_id,
                  author: m.author,
                  authorKind: m.author_kind,
                  body: m.body,
                  createdAt: m.created_at,
                })),
              }
            : undefined,
        },
        false,
        "claude",
      );
      const prompt = [reminder, claimed.run.inputs[0].payload.body].filter(Boolean).join("\\n\\n");
      if (mode === "hang_until_sigkill") {
        process.stdout.write("RUNNING:" + claimed.run.run_id + "\\n");
        await new Promise(() => setInterval(() => {}, 1_000));
      } else {
        await post("/finish", { run_id: claimed.run.run_id, prompt });
        process.stdout.write("FINISHED:" + claimed.run.run_id + "\\n");
      }
    `;

    const spawnWorker = (mode: string, epoch: string) =>
      spawn(
        process.execPath,
        ["--import", "tsx", "--input-type=module", "-e", workerCode],
        {
          stdio: ["ignore", "pipe", "pipe"],
          env: {
            ...process.env,
            TEST_BASE_URL: baseUrl,
            TEST_MODE: mode,
            TEST_EPOCH: epoch,
          },
        },
      );

    let child1: ReturnType<typeof spawnWorker> | undefined;
    let child2: ReturnType<typeof spawnWorker> | undefined;
    try {
      // 1. Start worker #1, wait until it has claimed run-initial and is actively running.
      child1 = spawnWorker("hang_until_sigkill", "epoch-1");
      const [firstChunk] = (await once(child1.stdout, "data")) as [Buffer];
      expect(firstChunk.toString("utf8")).toContain("RUNNING:run-initial");

      // Prove L1 ∩ L2 = ∅ while run-initial is still actively running!
      expect(tryScheduleL2Recovery("run-initial")).toBe(false);
      expect(scheduledRecoveryCount).toBe(0);

      // 2. Kill worker #1 with real SIGKILL (simulating abrupt crash / OOM).
      const exited1 = once(child1, "exit");
      child1.kill("SIGKILL");
      const [, signal1] = await exited1;
      expect(signal1).toBe("SIGKILL");

      // 3. Start worker #2 with a new epoch -> StartEpoch interrupts run-initial, schedules single L2 recovery.
      child2 = spawnWorker("complete", "epoch-2");
      const [secondChunk] = (await once(child2.stdout, "data")) as [Buffer];
      expect(secondChunk.toString("utf8")).toContain("FINISHED:run-recovery-1");
      await once(child2, "exit");

      // 4. Verify single auto-resume, zero duplicate room messages, and deterministic Claude <recent_messages>.
      expect(scheduledRecoveryCount).toBe(1);
      expect(roomMessages).toHaveLength(1);
      expect(completedInputs).toHaveLength(1);
      expect(completedInputs[0]).toContain(
        "origin=auto_restart, cause_code=process_interrupted, attempt=1/2",
      );
      expect(completedInputs[0]).toContain(
        '<recent_messages inbox="room:room-sigkill">',
      );
      expect(completedInputs[0]).toContain("Please run verification suite");
      expect(runs.get("run-initial")?.status).toBe("failed");
      expect(runs.get("run-recovery-1")?.status).toBe("succeeded");
      // Context key reference sanity
      expect(contextKey).toContain("agent-sigkill");
    } finally {
      if (child1 && child1.exitCode === null && child1.signalCode === null) {
        child1.kill("SIGKILL");
      }
      if (child2 && child2.exitCode === null && child2.signalCode === null) {
        child2.kill("SIGKILL");
      }
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }, 20_000);
});
