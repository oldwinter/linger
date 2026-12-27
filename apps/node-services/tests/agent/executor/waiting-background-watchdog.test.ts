import { describe, expect, it, vi } from "vitest";

import { projectRunEventToRuntimeStatus } from "../../../src/agent/agent-features/run-status/index.js";
import {
  ProviderRunCleanupError,
  ProviderRunInterruptedError,
  succeededRunResult,
  type AgentProvider,
  type AgentRun,
  type ExecutionSpec,
  type RunEvent,
  type RunResult,
  type RuntimeSession,
} from "../../../src/agent/executor/provider.js";
import { RunLoop } from "../../../src/agent/executor/run-loop.js";
import type {
  RuntimeStatusPublisher,
  RuntimeStatusUpdate,
} from "../../../src/agent/executor/runtime-status.js";
import type { Message } from "../../../src/agent/executor/types.js";
import {
  DEFAULT_WAITING_BACKGROUND_IDLE_TIMEOUT_MS,
  MAX_WAITING_BACKGROUND_IDLE_TIMEOUT_MS,
  MIN_WAITING_BACKGROUND_IDLE_TIMEOUT_MS,
  parseWaitingBackgroundIdleTimeoutMs,
  WaitingBackgroundWatchdog,
  type WaitingBackgroundTimeoutSnapshot,
} from "../../../src/agent/executor/waiting-background-watchdog.js";
import type { AgentLogger } from "../../../src/agent/observability/agent-log.js";
import { TestContextRuntimeState } from "../test-support/context-runtime-state.js";

const ROOM_REF = {
  kind: "meta",
  agentId: "agent-watchdog",
  roomId: "room-watchdog",
} as const;

class ScriptedStreamRun implements AgentRun {
  readonly cancelReasons: Array<
    "user_stop" | "waiting_background_timeout" | undefined
  > = [];
  readonly #queue: RunEvent[] = [];
  readonly #waiters: Array<() => void> = [];
  #closed = false;
  #resolve!: (result: RunResult) => void;
  #reject!: (error: unknown) => void;
  readonly #result: Promise<RunResult>;
  readonly #onCancel?: (
    reason: "user_stop" | "waiting_background_timeout" | undefined,
    run: ScriptedStreamRun,
  ) => void;

  readonly events: AsyncIterable<RunEvent>;

  constructor(
    onCancel?: (
      reason: "user_stop" | "waiting_background_timeout" | undefined,
      run: ScriptedStreamRun,
    ) => void,
  ) {
    this.#onCancel = onCancel;
    this.#result = new Promise<RunResult>((resolve, reject) => {
      this.#resolve = resolve;
      this.#reject = reject;
    });
    this.#result.catch(() => undefined);
    this.events = this.#iterate();
  }

  push(event: RunEvent): void {
    if (this.#closed) return;
    this.#queue.push(event);
    this.#notify();
  }

  complete(text: string): void {
    this.#closed = true;
    this.#notify();
    this.#resolve(succeededRunResult(text));
  }

  fail(error: unknown): void {
    this.#closed = true;
    this.#notify();
    this.#reject(error);
  }

  cancel(reason?: "user_stop" | "waiting_background_timeout"): void {
    this.cancelReasons.push(reason);
    if (this.#onCancel) {
      this.#onCancel(reason, this);
      return;
    }
    this.fail(
      new ProviderRunInterruptedError(`cancelled:${reason ?? "default"}`),
    );
  }

  wait(): Promise<RunResult> {
    return this.#result;
  }

  #notify(): void {
    while (this.#waiters.length > 0) {
      this.#waiters.shift()?.();
    }
  }

  async *#iterate(): AsyncGenerator<RunEvent> {
    while (!this.#closed || this.#queue.length > 0) {
      if (this.#queue.length === 0) {
        await new Promise<void>((resolve) => {
          this.#waiters.push(resolve);
        });
        continue;
      }
      yield this.#queue.shift()!;
    }
  }
}

class ScriptedProvider implements AgentProvider {
  readonly runs: ScriptedStreamRun[] = [];
  readonly startedRunRefs: string[] = [];

  async createSession(): Promise<RuntimeSession> {
    return { threadId: "thread-watchdog" };
  }

  async resumeSession(session: RuntimeSession): Promise<RuntimeSession> {
    return session;
  }

  async startRun(
    _session: RuntimeSession,
    _input: unknown,
    spec: ExecutionSpec,
  ): Promise<AgentRun> {
    if (spec.runContext?.executionRunRef) {
      this.startedRunRefs.push(spec.runContext.executionRunRef);
    }
    const next = this.runs.shift();
    if (!next) throw new Error("No scripted run queued");
    return next;
  }

  async steer() {
    return { turnId: "turn-1" };
  }

  async close(): Promise<void> {}
}

let msgSeq = 0;
function makeMessage(text: string): Message {
  return {
    messageId: `msg-wd-${++msgSeq}`,
    rawMessage: text,
    segments: [{ type: "text", content: text }],
    sourceInboxIds: ["room:room-watchdog"],
  };
}

describe("parseWaitingBackgroundIdleTimeoutMs", () => {
  it("defaults to 15 minutes and enforces explicit integer bounds", () => {
    expect(parseWaitingBackgroundIdleTimeoutMs(undefined)).toBe(
      DEFAULT_WAITING_BACKGROUND_IDLE_TIMEOUT_MS,
    );
    expect(parseWaitingBackgroundIdleTimeoutMs("   ")).toBe(
      DEFAULT_WAITING_BACKGROUND_IDLE_TIMEOUT_MS,
    );
    expect(
      parseWaitingBackgroundIdleTimeoutMs(
        String(MIN_WAITING_BACKGROUND_IDLE_TIMEOUT_MS),
      ),
    ).toBe(MIN_WAITING_BACKGROUND_IDLE_TIMEOUT_MS);
    expect(
      parseWaitingBackgroundIdleTimeoutMs(
        ` ${MAX_WAITING_BACKGROUND_IDLE_TIMEOUT_MS} `,
      ),
    ).toBe(MAX_WAITING_BACKGROUND_IDLE_TIMEOUT_MS);
    expect(() => parseWaitingBackgroundIdleTimeoutMs("29999")).toThrow(
      TypeError,
    );
    expect(() =>
      parseWaitingBackgroundIdleTimeoutMs(
        String(MAX_WAITING_BACKGROUND_IDLE_TIMEOUT_MS + 1),
      ),
    ).toThrow(TypeError);
    expect(() => parseWaitingBackgroundIdleTimeoutMs("15m")).toThrow(TypeError);
    expect(() => parseWaitingBackgroundIdleTimeoutMs("-1")).toThrow(TypeError);
  });
});

describe("WaitingBackgroundWatchdog", () => {
  it("fires after silent waiting_background duration and names the hung command with home-path redaction", () => {
    vi.useFakeTimers();
    try {
      let now = 1_000_000;
      const fired: WaitingBackgroundTimeoutSnapshot[] = [];
      const watchdog = new WaitingBackgroundWatchdog({
        idleTimeoutMs: 60_000,
        now: () => now,
        onTimeout: (snapshot) => fired.push(snapshot),
      });

      watchdog.observe({
        type: "activity.started",
        activityId: "activity-51da9466",
        kind: "command",
        title: "run_command",
        content: [
          {
            format: "code",
            label: "Command",
            content:
              "git -C /Users/alice/linger show 5315b7c8bc --stat && git fetch",
          },
        ],
      });
      watchdog.observe({
        type: "status.changed",
        status: "waiting_background",
      });

      // Duplicate waiting_background status must NOT reset the deadline.
      now += 40_000;
      vi.advanceTimersByTime(40_000);
      watchdog.observe({
        type: "status.changed",
        status: "waiting_background",
      });
      expect(fired).toHaveLength(0);

      now += 20_000;
      vi.advanceTimersByTime(20_000);
      expect(fired).toHaveLength(1);
      expect(fired[0]!.openActivities).toEqual([
        {
          activityId: "activity-51da9466",
          kind: "command",
          title: "run_command",
          isCommand: true,
          summary: "git -C ~/linger show 5315b7c8bc --stat && git fetch",
        },
      ]);
      expect(fired[0]!.detail).toContain("activity-51da9466");
      expect(fired[0]!.detail).toContain("~/linger");
      expect(fired[0]!.detail).not.toContain("/Users/alice/");
      expect(fired[0]!.detail).toContain("1m");
      watchdog.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("resets the idle timer on substantive progress events during waiting_background", () => {
    vi.useFakeTimers();
    try {
      let now = 2_000_000;
      const fired: WaitingBackgroundTimeoutSnapshot[] = [];
      const watchdog = new WaitingBackgroundWatchdog({
        idleTimeoutMs: 60_000,
        now: () => now,
        onTimeout: (snapshot) => fired.push(snapshot),
      });

      watchdog.observe({
        type: "activity.started",
        activityId: "activity-long-build",
        kind: "command",
        title: "run_command",
      });
      watchdog.observe({
        type: "status.changed",
        status: "waiting_background",
      });

      for (let i = 0; i < 4; i += 1) {
        now += 45_000;
        vi.advanceTimersByTime(45_000);
        watchdog.observe({
          type: "activity.updated",
          activityId: "activity-long-build",
          detail: `Building chunk ${i + 1}/4`,
        });
      }
      expect(fired).toHaveLength(0);

      // Still does not fire if another command finishes and model resumes working.
      now += 30_000;
      vi.advanceTimersByTime(30_000);
      watchdog.observe({
        type: "activity.finished",
        activityId: "activity-long-build",
        outcome: "succeeded",
      });
      watchdog.observe({ type: "status.changed", status: "working" });

      now += 180_000;
      vi.advanceTimersByTime(180_000);
      expect(fired).toHaveLength(0);
      watchdog.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not affect non-waiting_background runs", () => {
    vi.useFakeTimers();
    try {
      const fired: WaitingBackgroundTimeoutSnapshot[] = [];
      const watchdog = new WaitingBackgroundWatchdog({
        idleTimeoutMs: 10_000,
        onTimeout: (snapshot) => fired.push(snapshot),
      });

      watchdog.observe({ type: "status.changed", status: "working" });
      watchdog.observe({
        type: "status.changed",
        status: "thinking",
        title: "Analyzing architecture",
      });
      vi.advanceTimersByTime(60_000);
      expect(fired).toHaveLength(0);
      watchdog.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("ignores stale timer callbacks that fire after a progress reset, disarm/re-arm, or dispose", () => {
    let now = 5_000_000;
    const fired: WaitingBackgroundTimeoutSnapshot[] = [];
    const scheduled: Array<{
      id: number;
      callback: () => void;
      cleared: boolean;
    }> = [];
    let nextId = 0;

    const watchdog = new WaitingBackgroundWatchdog({
      idleTimeoutMs: 60_000,
      now: () => now,
      onTimeout: (snapshot) => fired.push(snapshot),
      setTimer: (callback) => {
        const handle = { id: ++nextId, callback, cleared: false };
        scheduled.push(handle);
        return handle as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimer: (timer) => {
        (timer as unknown as { cleared: boolean }).cleared = true;
      },
    });

    // Generation 1: enter waiting_background.
    watchdog.observe({
      type: "activity.started",
      activityId: "act-gen",
      kind: "command",
      title: "run_command",
    });
    watchdog.observe({ type: "status.changed", status: "waiting_background" });
    expect(scheduled).toHaveLength(1);
    const firstCallback = scheduled[0]!.callback;

    // Progress event resets timer -> Generation 2.
    now += 30_000;
    watchdog.observe({
      type: "activity.updated",
      activityId: "act-gen",
      detail: "still streaming",
    });
    expect(scheduled).toHaveLength(2);
    expect(scheduled[0]!.cleared).toBe(true);
    const secondCallback = scheduled[1]!.callback;

    // Stale Generation 1 callback fires late -> MUST NOT trigger timeout.
    now += 10_000;
    firstCallback();
    expect(fired).toHaveLength(0);
    expect(watchdog.waiting).toBe(true);

    // Disarm by leaving waiting_background, then re-enter waiting_background -> Generation 3.
    watchdog.observe({ type: "status.changed", status: "working" });
    expect(watchdog.waiting).toBe(false);
    // Stale callback fired while disarmed -> MUST NOT trigger timeout.
    secondCallback();
    expect(fired).toHaveLength(0);

    now += 5_000;
    watchdog.observe({ type: "status.changed", status: "waiting_background" });
    expect(scheduled).toHaveLength(3);
    const thirdCallback = scheduled[2]!.callback;

    // Stale Generation 1 & 2 callbacks fired AFTER re-entering waiting_background -> MUST NOT trigger!
    firstCallback();
    secondCallback();
    expect(fired).toHaveLength(0);
    expect(watchdog.waiting).toBe(true);

    // Only the active Generation 3 callback triggers timeout once.
    now += 60_000;
    thirdCallback();
    expect(fired).toHaveLength(1);

    // Re-invoking the same callback or earlier callbacks after firing does nothing.
    thirdCallback();
    firstCallback();
    expect(fired).toHaveLength(1);

    // Dispose blocks any late callback on a fresh watchdog as well.
    const disposedFired: WaitingBackgroundTimeoutSnapshot[] = [];
    const disposedCallbacks: Array<() => void> = [];
    const disposedWatchdog = new WaitingBackgroundWatchdog({
      idleTimeoutMs: 60_000,
      onTimeout: (snapshot) => disposedFired.push(snapshot),
      setTimer: (callback) => {
        disposedCallbacks.push(callback);
        return {} as ReturnType<typeof setTimeout>;
      },
      clearTimer: () => undefined,
    });
    disposedWatchdog.observe({
      type: "status.changed",
      status: "waiting_background",
    });
    disposedWatchdog.dispose();
    disposedCallbacks[0]!();
    expect(disposedFired).toHaveLength(0);
  });

  it("redacts headers, URL credentials, vendor tokens, flags, env vars, and query secrets in timeout diagnostics", () => {
    vi.useFakeTimers();
    try {
      const secretCases = [
        {
          cmd: "curl -H 'Authorization: Bearer tok_header_secret_123' https://api.example.com/v1/jobs",
          leaked: ["tok_header_secret_123"],
          kept: ["https://api.example.com/v1/jobs"],
        },
        {
          cmd: 'curl -H "Authorization: Basic dXNlcjpwYXNz" https://api.example.com/v1/basic',
          leaked: ["dXNlcjpwYXNz"],
          kept: ["https://api.example.com/v1/basic"],
        },
        {
          cmd: "git clone https://alice:s3cr3tPass@github.com/org/repo.git",
          leaked: ["alice:s3cr3tPass", "s3cr3tPass"],
          kept: ["https://[REDACTED]@github.com/org/repo.git"],
        },
        {
          cmd: "curl http://rawurltoken999@internal.example.local/api",
          leaked: ["rawurltoken999"],
          kept: ["http://[REDACTED]@internal.example.local/api"],
        },
        {
          cmd: "TOKEN=t1 API_KEY=k2 ACCESS_KEY=a3 gh --token ghp_1234567890abcdef1234567890abcdef1234",
          leaked: [
            "t1",
            "k2",
            "a3",
            "ghp_1234567890abcdef1234567890abcdef1234",
          ],
          kept: [
            "TOKEN=[REDACTED]",
            "API_KEY=[REDACTED]",
            "ACCESS_KEY=[REDACTED]",
          ],
        },
        {
          cmd: "curl 'https://api.example.com/x?token=q1&api_key=q2&access_token=q3'",
          leaked: ["q1", "q2", "q3"],
          kept: ["api.example.com/x?token=[REDACTED]"],
        },
        {
          cmd: "echo sk-ant-api03-1234567890abcdef xoxb-123456789012-abcdef xapp-1-A123456-7890123-abcdef AIzaSyD1234567890abcdef1234567890abcdef AKIAIOSFODNN7EXAMPLE eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTYifQ.sig1234567890",
          leaked: [
            "sk-ant-api03-1234567890abcdef",
            "xoxb-123456789012-abcdef",
            "xapp-1-A123456-7890123-abcdef",
            "AIzaSyD1234567890abcdef1234567890abcdef",
            "AKIAIOSFODNN7EXAMPLE",
            "eyJhbGciOiJIUzI1NiJ9",
          ],
          kept: ["[REDACTED]"],
        },
      ];

      for (const [index, entry] of secretCases.entries()) {
        const fired: WaitingBackgroundTimeoutSnapshot[] = [];
        const watchdog = new WaitingBackgroundWatchdog({
          idleTimeoutMs: 30_000,
          onTimeout: (snapshot) => fired.push(snapshot),
        });
        watchdog.observe({
          type: "activity.started",
          activityId: `act-secret-${index}`,
          kind: "command",
          title: "run_command",
          content: [{ format: "code", label: "Command", content: entry.cmd }],
        });
        watchdog.observe({
          type: "status.changed",
          status: "waiting_background",
        });
        vi.advanceTimersByTime(30_000);
        expect(fired).toHaveLength(1);
        const snapshot = fired[0]!;
        const combined = [
          snapshot.openActivities[0]?.summary ?? "",
          snapshot.activityNoticeText,
          snapshot.detail,
        ].join("\n");
        for (const secret of entry.leaked) {
          expect(combined).not.toContain(secret);
        }
        for (const expected of entry.kept) {
          expect(combined).toContain(expected);
        }
        watchdog.dispose();
      }
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("RunLoop waiting_background idle watchdog integration", () => {
  it("terminates a hung waiting_background run, records diagnostics, and immediately unblocks queued room runs", async () => {
    const state = Object.assign(
      new TestContextRuntimeState({
        databasePath: ":memory:",
        ref: ROOM_REF,
      }),
      { executionEpoch: () => "epoch-wd-1" },
    );
    const provider = new ScriptedProvider();
    const publishedUpdates: Array<{
      runId: string;
      updates: RuntimeStatusUpdate[];
    }> = [];
    const logs: Array<{
      level: string;
      event: string;
      fields?: Readonly<Record<string, unknown>>;
    }> = [];
    const logger: AgentLogger = {
      log: (level, event, fields) => {
        logs.push({ level, event, fields });
      },
      child: () => logger,
    };
    const statusPublisher: RuntimeStatusPublisher = {
      open: async ({ executionId }) => ({
        publish: async (updates) => {
          publishedUpdates.push({
            runId: executionId,
            updates: [...updates],
          });
        },
        markReady: async () => undefined,
      }),
      close: async () => undefined,
    };

    const run1 = new ScriptedStreamRun();
    const run2 = new ScriptedStreamRun();
    provider.runs.push(run1, run2);

    const terminals = new Map<string, unknown>();
    const loop = new RunLoop({
      logger,
      executionContextRef: ROOM_REF,
      provider,
      runtimeName: "antigravity",
      runtimeSession: { threadId: "thread-watchdog" },
      state,
      runtimeStatusPublisher: statusPublisher,
      waitingBackgroundIdleTimeoutMs: 60,
      prepareInput: (message) => message,
      onRunEvent: (event) => {
        const update = projectRunEventToRuntimeStatus(event);
        return update ? [update] : [];
      },
      onRunTerminal: (runId, terminal) => {
        terminals.set(runId, terminal);
      },
    });

    try {
      const firstRunId = state.enqueueTrustedTurn([
        makeMessage("Run git show"),
      ]);
      const secondRunId = state.enqueueTrustedTurn([
        makeMessage("Follow-up queued while room is locked"),
      ]);

      loop.start();

      // Wait for run 1 to be started by provider.
      await vi.waitFor(() => {
        expect(provider.startedRunRefs).toContain(firstRunId);
      });

      run1.push({ type: "run.started" });
      run1.push({
        type: "activity.started",
        activityId: "activity-hung-git",
        kind: "command",
        title: "run_command",
        content: [
          {
            format: "code",
            label: "Command",
            content: "git -C /Users/dev/repo show 5315b7c8bc --stat",
          },
        ],
      });
      run1.push({
        type: "status.changed",
        status: "waiting_background",
      });

      // Watchdog fires after 60ms, cancels run 1, releases lock, and claims run 2!
      await vi.waitFor(
        () => {
          expect(provider.startedRunRefs).toContain(secondRunId);
        },
        { timeout: 3_000 },
      );

      // Complete run 2 normally.
      run2.push({ type: "run.started" });
      run2.push({
        type: "message.delta",
        messageId: "reply-2",
        delta: "Unblocked and completed!",
      });
      run2.complete("Unblocked and completed!");

      await vi.waitFor(() => {
        expect(state.getLocalRun(secondRunId)?.status).toBe("succeeded");
      });
      await loop.drain({ cancelActive: false });

      expect(run1.cancelReasons).toEqual(["waiting_background_timeout"]);
      const run1Record = state.getLocalRun(firstRunId);
      expect(run1Record?.status).toBe("failed");
      expect(run1Record?.terminal).toMatchObject({
        type: "failed",
        failure: {
          code: "waiting_background_timeout",
          runtime_type: "antigravity",
        },
      });
      expect(
        (
          run1Record?.terminal as {
            failure?: { detail?: string };
          }
        )?.failure?.detail,
      ).toContain("activity-hung-git");

      const run2Record = state.getLocalRun(secondRunId);
      expect(run2Record?.status).toBe("succeeded");
      expect(terminals.get(firstRunId)).toMatchObject({ type: "failed" });
      expect(terminals.get(secondRunId)).toMatchObject({ type: "succeeded" });

      // Structured diagnostic log recorded.
      const timeoutLog = logs.find(
        (entry) => entry.event === "local_run.waiting_background_timeout",
      );
      expect(timeoutLog).toBeDefined();
      expect(timeoutLog?.fields?.openActivityIds).toEqual([
        "activity-hung-git",
      ]);

      // Hung command activity was finished as failed with timeout notice in presentation events.
      const run1Updates = publishedUpdates
        .filter((entry) => entry.runId === firstRunId)
        .flatMap((entry) => entry.updates);
      expect(run1Updates).toContainEqual(
        expect.objectContaining({
          type: "activity.finished",
          activityId: "activity-hung-git",
          outcome: "failed",
        }),
      );
    } finally {
      await loop.drain({ cancelActive: true });
      state.close();
    }
  });

  it("does not kill a waiting_background run that keeps emitting activity updates", async () => {
    const state = Object.assign(
      new TestContextRuntimeState({
        databasePath: ":memory:",
        ref: ROOM_REF,
      }),
      { executionEpoch: () => "epoch-wd-1" },
    );
    const provider = new ScriptedProvider();
    const run = new ScriptedStreamRun();
    provider.runs.push(run);

    const logger: AgentLogger = { log: () => undefined, child: () => logger };
    const loop = new RunLoop({
      logger,
      executionContextRef: ROOM_REF,
      provider,
      runtimeName: "antigravity",
      runtimeSession: { threadId: "thread-watchdog" },
      state,
      waitingBackgroundIdleTimeoutMs: 90,
      prepareInput: (message) => message,
      onRunEvent: (event) => {
        const update = projectRunEventToRuntimeStatus(event);
        return update ? [update] : [];
      },
    });

    try {
      const runId = state.enqueueTrustedTurn([makeMessage("Long test run")]);
      loop.start();
      await vi.waitFor(() => {
        expect(provider.startedRunRefs).toContain(runId);
      });

      run.push({ type: "run.started" });
      run.push({
        type: "activity.started",
        activityId: "activity-streaming-tests",
        kind: "command",
        title: "run_command",
      });
      run.push({ type: "status.changed", status: "waiting_background" });

      // Total elapsed > 120ms (> 90ms timeout), but progress every 40ms keeps resetting watchdog.
      for (let step = 1; step <= 3; step += 1) {
        await new Promise((resolve) => setTimeout(resolve, 40));
        run.push({
          type: "activity.updated",
          activityId: "activity-streaming-tests",
          detail: `Running shard ${step}/3`,
        });
      }
      run.push({
        type: "activity.finished",
        activityId: "activity-streaming-tests",
        outcome: "succeeded",
      });
      run.push({ type: "status.changed", status: "working" });
      run.push({
        type: "message.delta",
        messageId: "reply-ok",
        delta: "All tests green.",
      });
      run.complete("All tests green.");

      await vi.waitFor(() => {
        expect(state.getLocalRun(runId)?.status).toBe("succeeded");
      });
      await loop.drain({ cancelActive: false });

      expect(run.cancelReasons).toEqual([]);
      const record = state.getLocalRun(runId);
      expect(record?.status).toBe("succeeded");
    } finally {
      await loop.drain({ cancelActive: true });
      state.close();
    }
  });

  it("preserves cleanup_unconfirmed when watchdog cancellation fails process cleanup", async () => {
    const state = Object.assign(
      new TestContextRuntimeState({
        databasePath: ":memory:",
        ref: ROOM_REF,
      }),
      { executionEpoch: () => "epoch-wd-1" },
    );
    const provider = new ScriptedProvider();
    const run = new ScriptedStreamRun((_reason, self) => {
      self.fail(new ProviderRunCleanupError({ cause: new Error("pid alive") }));
    });
    provider.runs.push(run);

    const logger: AgentLogger = { log: () => undefined, child: () => logger };
    const loop = new RunLoop({
      logger,
      executionContextRef: ROOM_REF,
      provider,
      runtimeName: "antigravity",
      runtimeSession: { threadId: "thread-watchdog" },
      state,
      waitingBackgroundIdleTimeoutMs: 40,
      prepareInput: (message) => message,
      onRunEvent: (event) => {
        const update = projectRunEventToRuntimeStatus(event);
        return update ? [update] : [];
      },
    });

    try {
      const runId = state.enqueueTrustedTurn([makeMessage("Stubborn child")]);
      loop.start();
      await vi.waitFor(() => {
        expect(provider.startedRunRefs).toContain(runId);
      });

      run.push({ type: "run.started" });
      run.push({ type: "status.changed", status: "waiting_background" });

      await vi.waitFor(() => {
        expect(state.getLocalRun(runId)?.status).toBe("failed");
      });
      await loop.drain({ cancelActive: false });

      const record = state.getLocalRun(runId);
      expect(record?.status).toBe("failed");
      expect(record?.terminal).toMatchObject({
        type: "failed",
        failure: {
          code: "cleanup_unconfirmed",
          runtime_type: "antigravity",
        },
      });
    } finally {
      await loop.drain({ cancelActive: true });
      state.close();
    }
  });
});

describe("WaitingBackgroundWatchdog human-approval pause-aware timeouts", () => {
  it("pauses a 15m window at 5m for 25m without timing out and resumes with the remaining 10m", () => {
    vi.useFakeTimers();
    try {
      let nowMs = 1_000_000;
      const timeouts: WaitingBackgroundTimeoutSnapshot[] = [];
      const watchdog = new WaitingBackgroundWatchdog({
        idleTimeoutMs: 15 * 60_000,
        onTimeout: (snapshot) => timeouts.push(snapshot),
        now: () => nowMs,
      });

      const advance = (ms: number) => {
        nowMs += ms;
        vi.advanceTimersByTime(ms);
      };

      watchdog.observe({
        type: "status.changed",
        status: "waiting_background",
      });
      advance(5 * 60_000);
      expect(timeouts).toHaveLength(0);

      // Human approval starts at 5m; 25m elapse while waiting on human.
      watchdog.pauseForHumanApproval("approval-1");
      expect(watchdog.pausedForHumanApproval).toBe(true);
      advance(25 * 60_000);
      expect(timeouts).toHaveLength(0);

      // Human responds at 30m wall-clock; 10m active budget must remain.
      watchdog.resumeFromHumanApproval("approval-1");
      expect(watchdog.pausedForHumanApproval).toBe(false);
      advance(9 * 60_000 + 59_000);
      expect(timeouts).toHaveLength(0);

      advance(1_000);
      expect(timeouts).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("reference-counts concurrent approval tokens before resuming countdown", () => {
    vi.useFakeTimers();
    try {
      let nowMs = 5_000_000;
      const timeouts: WaitingBackgroundTimeoutSnapshot[] = [];
      const watchdog = new WaitingBackgroundWatchdog({
        idleTimeoutMs: 10 * 60_000,
        onTimeout: (snapshot) => timeouts.push(snapshot),
        now: () => nowMs,
      });

      const advance = (ms: number) => {
        nowMs += ms;
        vi.advanceTimersByTime(ms);
      };

      watchdog.observe({
        type: "status.changed",
        status: "waiting_background",
      });
      advance(4 * 60_000);

      watchdog.pauseForHumanApproval("tok-a");
      watchdog.pauseForHumanApproval("tok-b");
      advance(15 * 60_000);
      expect(timeouts).toHaveLength(0);

      // Resolving only tok-a must keep the watchdog paused.
      watchdog.resumeFromHumanApproval("tok-a");
      expect(watchdog.pausedForHumanApproval).toBe(true);
      advance(15 * 60_000);
      expect(timeouts).toHaveLength(0);

      // Resolving tok-b resumes the remaining 6m active budget.
      watchdog.resumeFromHumanApproval("tok-b");
      expect(watchdog.pausedForHumanApproval).toBe(false);
      advance(5 * 60_000 + 59_000);
      expect(timeouts).toHaveLength(0);

      advance(1_000);
      expect(timeouts).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("enforces the 24h safety wall-clock cap on orphaned human approval waits", () => {
    vi.useFakeTimers();
    try {
      let nowMs = 10_000_000;
      const timeouts: WaitingBackgroundTimeoutSnapshot[] = [];
      const watchdog = new WaitingBackgroundWatchdog({
        idleTimeoutMs: 15 * 60_000,
        onTimeout: (snapshot) => timeouts.push(snapshot),
        now: () => nowMs,
      });

      const advance = (ms: number) => {
        nowMs += ms;
        vi.advanceTimersByTime(ms);
      };

      watchdog.observe({
        type: "status.changed",
        status: "waiting_background",
      });
      advance(2 * 60_000);
      watchdog.pauseForHumanApproval("orphaned-approval");

      advance(23 * 60 * 60_000 + 59 * 60_000);
      expect(timeouts).toHaveLength(0);

      advance(60_000);
      expect(timeouts).toHaveLength(1);
      expect(timeouts[0]!.idleTimeoutMs).toBe(24 * 60 * 60_000);
    } finally {
      vi.useRealTimers();
    }
  });

  it("pauses on interaction and human-blocking review activities, but not automated stop_review", () => {
    vi.useFakeTimers();
    try {
      let nowMs = 20_000_000;
      const timeouts: WaitingBackgroundTimeoutSnapshot[] = [];
      const watchdog = new WaitingBackgroundWatchdog({
        idleTimeoutMs: 10 * 60_000,
        onTimeout: (snapshot) => timeouts.push(snapshot),
        now: () => nowMs,
      });

      const advance = (ms: number) => {
        nowMs += ms;
        vi.advanceTimersByTime(ms);
      };

      watchdog.observe({
        type: "status.changed",
        status: "waiting_background",
      });
      advance(4 * 60_000);

      // Interaction activity pauses countdown.
      watchdog.observe({
        type: "activity.started",
        activityId: "act-interaction-1",
        kind: "interaction",
        title: "Confirm deployment",
      });
      advance(20 * 60_000);
      expect(timeouts).toHaveLength(0);

      watchdog.observe({
        type: "activity.finished",
        activityId: "act-interaction-1",
        outcome: "succeeded",
      });
      advance(2 * 60_000);
      expect(timeouts).toHaveLength(0);

      // Human-blocking review pauses countdown.
      watchdog.observe({
        type: "activity.started",
        activityId: "act-review-1",
        kind: "review",
        title: "permission_review",
      });
      advance(20 * 60_000);
      expect(timeouts).toHaveLength(0);

      watchdog.observe({
        type: "activity.finished",
        activityId: "act-review-1",
        outcome: "succeeded",
      });

      // Automated stop_review must NOT pause countdown.
      watchdog.observe({
        type: "activity.started",
        activityId: "act-stop-review",
        kind: "review",
        title: "stop_review",
      });
      expect(watchdog.pausedForHumanApproval).toBe(false);
      // stop_review reset active timer to 10m; advancing 10m fires timeout.
      advance(10 * 60_000);
      expect(timeouts).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("wires ExecutionSpec.onHumanApprovalWaitChange in RunLoop and cleans up on abort/completion", async () => {
    const state = Object.assign(
      new TestContextRuntimeState({
        databasePath: ":memory:",
        ref: ROOM_REF,
      }),
      { executionEpoch: () => "epoch-wd-approval" },
    );
    let capturedOnWaitChange: ExecutionSpec["onHumanApprovalWaitChange"];
    const run = new ScriptedStreamRun();
    const provider: AgentProvider = {
      async createSession() {
        return { threadId: "thread-approval" };
      },
      async resumeSession(session: RuntimeSession) {
        return session;
      },
      async startRun(
        _session: RuntimeSession,
        _input,
        spec: ExecutionSpec,
      ): Promise<AgentRun> {
        capturedOnWaitChange = spec.onHumanApprovalWaitChange;
        return run;
      },
      async steer() {
        return { turnId: "turn-1" };
      },
      async close() {
        return;
      },
    };

    const logger: AgentLogger = { log: () => undefined, child: () => logger };
    const loop = new RunLoop({
      logger,
      executionContextRef: ROOM_REF,
      provider,
      runtimeName: "codex",
      runtimeSession: { threadId: "thread-approval" },
      state,
      waitingBackgroundIdleTimeoutMs: 60,
      prepareInput: (message) => message,
      onRunEvent: (event) => {
        const update = projectRunEventToRuntimeStatus(event);
        return update ? [update] : [];
      },
    });

    try {
      const runId = state.enqueueTrustedTurn([makeMessage("Wait for human")]);
      loop.start();
      await vi.waitFor(() => {
        expect(capturedOnWaitChange).toBeDefined();
      });

      run.push({ type: "run.started" });
      run.push({ type: "status.changed", status: "waiting_background" });
      capturedOnWaitChange?.({ token: "remote:human:op1:req1", waiting: true });

      // Exceed idle timeout (60ms) while paused for human approval.
      await new Promise((resolve) => setTimeout(resolve, 140));
      expect(run.cancelReasons).toEqual([]);

      // Resume approval and finish cleanly without spurious timeout.
      capturedOnWaitChange?.({
        token: "remote:human:op1:req1",
        waiting: false,
      });
      run.push({
        type: "message.delta",
        messageId: "reply-approved",
        delta: "Approved and completed.",
      });
      run.complete("Approved and completed.");

      await vi.waitFor(() => {
        expect(state.getLocalRun(runId)?.status).toBe("succeeded");
      });
      expect(run.cancelReasons).toEqual([]);
    } finally {
      await loop.drain({ cancelActive: true });
      state.close();
    }
  });

  it("accumulates human-approval pause duration across pause/resume cycles and fires at cumulative 24h", () => {
    vi.useFakeTimers();
    try {
      let nowMs = 30_000_000;
      const timeouts: WaitingBackgroundTimeoutSnapshot[] = [];
      const watchdog = new WaitingBackgroundWatchdog({
        idleTimeoutMs: 15 * 60_000,
        onTimeout: (snapshot) => timeouts.push(snapshot),
        now: () => nowMs,
      });

      const advance = (ms: number) => {
        nowMs += ms;
        vi.advanceTimersByTime(ms);
      };

      const HOUR = 60 * 60_000;
      watchdog.observe({
        type: "status.changed",
        status: "waiting_background",
      });

      // Round 1: 20h pause, then 1s active.
      watchdog.pauseForHumanApproval("approval-round-1");
      advance(20 * HOUR);
      expect(timeouts).toHaveLength(0);
      watchdog.resumeFromHumanApproval("approval-round-1");
      advance(1_000);
      expect(timeouts).toHaveLength(0);

      // Round 2: only 4h of cumulative 24h cap remain; must fire at +4h (not +24h).
      watchdog.pauseForHumanApproval("approval-round-2");
      advance(3 * HOUR + 59 * 60_000 + 59_000);
      expect(timeouts).toHaveLength(0);

      advance(1_000);
      expect(timeouts).toHaveLength(1);
      expect(timeouts[0]!.idleTimeoutMs).toBe(24 * HOUR);
      expect(timeouts[0]!.idleDurationMs).toBe(24 * HOUR);

      // Round 3 after terminal timeout must be a safe no-op.
      watchdog.resumeFromHumanApproval("approval-round-2");
      advance(1_000);
      watchdog.pauseForHumanApproval("approval-round-3");
      advance(20 * HOUR);
      expect(timeouts).toHaveLength(1);
      watchdog.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("retains cumulative pause accounting across leaving and re-entering waiting_background", () => {
    vi.useFakeTimers();
    try {
      let nowMs = 35_000_000;
      const timeouts: WaitingBackgroundTimeoutSnapshot[] = [];
      const watchdog = new WaitingBackgroundWatchdog({
        idleTimeoutMs: 15 * 60_000,
        onTimeout: (snapshot) => timeouts.push(snapshot),
        now: () => nowMs,
      });

      const advance = (ms: number) => {
        nowMs += ms;
        vi.advanceTimersByTime(ms);
      };

      const HOUR = 60 * 60_000;
      watchdog.observe({
        type: "status.changed",
        status: "waiting_background",
      });
      watchdog.pauseForHumanApproval("cycle-1");
      advance(16 * HOUR);
      watchdog.resumeFromHumanApproval("cycle-1");
      expect(timeouts).toHaveLength(0);

      // Briefly leave and re-enter waiting_background; prior 16h pause must still count.
      watchdog.observe({ type: "status.changed", status: "working" });
      advance(5_000);
      watchdog.observe({
        type: "status.changed",
        status: "waiting_background",
      });
      watchdog.pauseForHumanApproval("cycle-2");
      advance(7 * HOUR + 59 * 60_000 + 59_000);
      expect(timeouts).toHaveLength(0);

      advance(1_000);
      expect(timeouts).toHaveLength(1);
      expect(timeouts[0]!.idleTimeoutMs).toBe(24 * HOUR);
      watchdog.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not refill remaining active idle budget when heartbeats or activity arrive while paused", () => {
    vi.useFakeTimers();
    try {
      let nowMs = 40_000_000;
      const timeouts: WaitingBackgroundTimeoutSnapshot[] = [];
      const watchdog = new WaitingBackgroundWatchdog({
        idleTimeoutMs: 15 * 60_000,
        onTimeout: (snapshot) => timeouts.push(snapshot),
        now: () => nowMs,
      });

      const advance = (ms: number) => {
        nowMs += ms;
        vi.advanceTimersByTime(ms);
      };

      watchdog.observe({
        type: "activity.started",
        activityId: "act-bg-1",
        kind: "command",
        title: "run_command",
      });
      watchdog.observe({
        type: "status.changed",
        status: "waiting_background",
      });

      // Consume 10m of the 15m active budget, leaving 5m.
      advance(10 * 60_000);
      expect(timeouts).toHaveLength(0);

      watchdog.pauseForHumanApproval("approval-keep-budget");

      // Substantive progress / heartbeat events during pause MUST NOT refill active budget
      // or arm an active idle timer.
      advance(5 * 60_000);
      watchdog.observe({
        type: "activity.updated",
        activityId: "act-bg-1",
        detail: "background heartbeat",
      });
      advance(5 * 60_000);
      watchdog.observe({
        type: "tool.called",
        callId: "call-heartbeat-1",
        toolName: "heartbeat_poll",
        input: {},
      });
      watchdog.observe({
        type: "message.delta",
        messageId: "m-paused",
        delta: "still waiting",
      });
      advance(10 * 60_000);
      expect(timeouts).toHaveLength(0);

      // Resuming must preserve only the remaining 5m active budget (not 15m).
      watchdog.resumeFromHumanApproval("approval-keep-budget");
      advance(4 * 60_000 + 59_000);
      expect(timeouts).toHaveLength(0);

      advance(1_000);
      expect(timeouts).toHaveLength(1);
      expect(timeouts[0]!.idleTimeoutMs).toBe(15 * 60_000);
      watchdog.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("still refreshes active idle budget on genuine activity after resuming from pause", () => {
    vi.useFakeTimers();
    try {
      let nowMs = 45_000_000;
      const timeouts: WaitingBackgroundTimeoutSnapshot[] = [];
      const watchdog = new WaitingBackgroundWatchdog({
        idleTimeoutMs: 15 * 60_000,
        onTimeout: (snapshot) => timeouts.push(snapshot),
        now: () => nowMs,
      });

      const advance = (ms: number) => {
        nowMs += ms;
        vi.advanceTimersByTime(ms);
      };

      watchdog.observe({
        type: "activity.started",
        activityId: "act-bg-2",
        kind: "command",
        title: "run_command",
      });
      watchdog.observe({
        type: "status.changed",
        status: "waiting_background",
      });
      advance(10 * 60_000);

      watchdog.pauseForHumanApproval("approval-post-resume");
      advance(10 * 60_000);
      watchdog.observe({
        type: "activity.updated",
        activityId: "act-bg-2",
        detail: "ignored heartbeat while paused",
      });
      watchdog.resumeFromHumanApproval("approval-post-resume");

      // 3m into the remaining 5m budget, genuine post-resume activity refreshes to full 15m.
      advance(3 * 60_000);
      expect(timeouts).toHaveLength(0);
      watchdog.observe({
        type: "activity.updated",
        activityId: "act-bg-2",
        detail: "real progress after resume",
      });

      advance(14 * 60_000 + 59_000);
      expect(timeouts).toHaveLength(0);
      advance(1_000);
      expect(timeouts).toHaveLength(1);
      watchdog.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("fires immediately when pausing after cumulative pause cap is already exhausted and handles re-entrant resume safely", () => {
    vi.useFakeTimers();
    try {
      let nowMs = 50_000_000;
      const timeouts: WaitingBackgroundTimeoutSnapshot[] = [];
      const watchdog = new WaitingBackgroundWatchdog({
        idleTimeoutMs: 15 * 60_000,
        humanApprovalWallClockCapMs: 60_000,
        onTimeout: (snapshot) => {
          timeouts.push(snapshot);
          // Simulate provider cancel() synchronously releasing active approval tokens.
          watchdog.resumeFromHumanApproval("tok-exhausted");
        },
        now: () => nowMs,
      });

      const advance = (ms: number) => {
        nowMs += ms;
        vi.advanceTimersByTime(ms);
      };

      // Exhaust the entire 60s pause cap while outside waiting_background.
      watchdog.pauseForHumanApproval("tok-pre-wait");
      advance(60_000);
      watchdog.resumeFromHumanApproval("tok-pre-wait");
      expect(timeouts).toHaveLength(0);

      // Entering waiting_background and pausing with 0ms pause budget left fires immediately.
      watchdog.observe({
        type: "status.changed",
        status: "waiting_background",
      });
      watchdog.pauseForHumanApproval("tok-exhausted");
      expect(timeouts).toHaveLength(1);
      expect(timeouts[0]!.idleTimeoutMs).toBe(60_000);
      expect(timeouts[0]!.idleDurationMs).toBe(60_000);

      advance(120_000);
      expect(timeouts).toHaveLength(1);
      watchdog.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("preserves pause idempotency, clamps backward clock jumps, and disposes cleanly while paused", () => {
    vi.useFakeTimers();
    try {
      let nowMs = 60_000_000;
      const timeouts: WaitingBackgroundTimeoutSnapshot[] = [];
      const watchdog = new WaitingBackgroundWatchdog({
        idleTimeoutMs: 15 * 60_000,
        humanApprovalWallClockCapMs: 100_000,
        onTimeout: (snapshot) => timeouts.push(snapshot),
        now: () => nowMs,
      });

      const advance = (ms: number) => {
        nowMs += ms;
        vi.advanceTimersByTime(ms);
      };

      watchdog.observe({
        type: "status.changed",
        status: "waiting_background",
      });

      // Unknown or redundant resumes while unpaused are safe no-ops.
      watchdog.resumeFromHumanApproval("nonexistent");
      watchdog.resumeFromHumanApproval("   ");

      // Repeated pause calls with the same token do not reset the wall-cap timer or double-count.
      watchdog.pauseForHumanApproval("tok-1");
      advance(40_000);
      watchdog.pauseForHumanApproval("tok-1");
      watchdog.pauseForHumanApproval("  tok-1  ");
      watchdog.resumeFromHumanApproval("tok-1");
      watchdog.resumeFromHumanApproval("tok-1");

      // Backward clock jump during a pause clamps elapsed delta to 0 (never subtracts from accumulated 40s).
      watchdog.pauseForHumanApproval("tok-backward");
      nowMs -= 30_000;
      watchdog.resumeFromHumanApproval("tok-backward");

      // Remaining pause cap is still exactly 60s (100s - 40s).
      watchdog.pauseForHumanApproval("tok-2");
      advance(59_000);
      expect(timeouts).toHaveLength(0);
      advance(1_000);
      expect(timeouts).toHaveLength(1);
      watchdog.dispose();

      // Disposing during an active pause cancels both active and wall-cap timers cleanly.
      const disposedTimeouts: WaitingBackgroundTimeoutSnapshot[] = [];
      let disposedNow = 70_000_000;
      const disposedWatchdog = new WaitingBackgroundWatchdog({
        idleTimeoutMs: 15 * 60_000,
        humanApprovalWallClockCapMs: 60_000,
        onTimeout: (snapshot) => disposedTimeouts.push(snapshot),
        now: () => disposedNow,
      });
      disposedWatchdog.observe({
        type: "status.changed",
        status: "waiting_background",
      });
      disposedWatchdog.pauseForHumanApproval("tok-dispose");
      disposedNow += 10_000;
      vi.advanceTimersByTime(10_000);
      disposedWatchdog.dispose();
      disposedNow += 200_000;
      vi.advanceTimersByTime(200_000);
      expect(disposedTimeouts).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("triggers pause-cap timeout on final resumeFromHumanApproval at exact 24h before wall timer dispatches without leaking timers", () => {
    const HOUR = 60 * 60_000;
    let nowMs = 80_000_000;
    const timeouts: WaitingBackgroundTimeoutSnapshot[] = [];
    const liveTimers = new Map<
      number,
      { readonly id: number; readonly delayMs: number; readonly cb: () => void }
    >();
    const allTimers: Array<{
      readonly id: number;
      readonly delayMs: number;
      readonly cb: () => void;
    }> = [];
    let nextTimerId = 0;

    const watchdog = new WaitingBackgroundWatchdog({
      idleTimeoutMs: 15 * 60_000,
      onTimeout: (snapshot) => timeouts.push(snapshot),
      now: () => nowMs,
      setTimer: (cb, delayMs) => {
        const entry = { id: ++nextTimerId, delayMs, cb };
        liveTimers.set(entry.id, entry);
        allTimers.push(entry);
        return entry as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimer: (timer) => {
        liveTimers.delete((timer as unknown as { id: number }).id);
      },
    });

    watchdog.observe({
      type: "status.changed",
      status: "waiting_background",
    });
    expect(liveTimers.size).toBe(1);

    // Round 1: pause 20h, then resume.
    watchdog.pauseForHumanApproval("r1");
    expect(liveTimers.size).toBe(1);
    nowMs += 20 * HOUR;
    watchdog.resumeFromHumanApproval("r1");
    expect(timeouts).toHaveLength(0);
    expect(liveTimers.size).toBe(1);

    // 1s active, then Round 2 pause for exact remaining 4h.
    nowMs += 1_000;
    watchdog.pauseForHumanApproval("r2");
    expect(liveTimers.size).toBe(1);
    const dueWallTimer = allTimers[allTimers.length - 1]!;
    expect(dueWallTimer.delayMs).toBe(4 * HOUR);

    // Same-tick race: clock reaches exact 24h cumulative pause and resume runs BEFORE wall timer callback dispatches.
    nowMs += 4 * HOUR;
    watchdog.resumeFromHumanApproval("r2");

    expect(timeouts).toHaveLength(1);
    expect(timeouts[0]!.idleTimeoutMs).toBe(24 * HOUR);
    expect(timeouts[0]!.idleDurationMs).toBe(24 * HOUR);
    expect(watchdog.waiting).toBe(false);
    expect(liveTimers.size).toBe(0);

    // Late dispatch of the invalidated wall-cap callback must be a no-op.
    dueWallTimer.cb();
    expect(timeouts).toHaveLength(1);
    watchdog.dispose();
  });

  it("resumes normally at 24h minus 1ms and leaves exact 1ms pause budget for a subsequent pause", () => {
    vi.useFakeTimers();
    try {
      const HOUR = 60 * 60_000;
      let nowMs = 85_000_000;
      const timeouts: WaitingBackgroundTimeoutSnapshot[] = [];
      const watchdog = new WaitingBackgroundWatchdog({
        idleTimeoutMs: 15 * 60_000,
        onTimeout: (snapshot) => timeouts.push(snapshot),
        now: () => nowMs,
      });

      const advance = (ms: number) => {
        nowMs += ms;
        vi.advanceTimersByTime(ms);
      };

      watchdog.observe({
        type: "status.changed",
        status: "waiting_background",
      });
      watchdog.pauseForHumanApproval("b1");
      advance(20 * HOUR);
      watchdog.resumeFromHumanApproval("b1");
      advance(1_000);

      // Pause 3h59m59.999s -> cumulative 24h - 1ms -> resumes cleanly with 1ms pause budget left.
      watchdog.pauseForHumanApproval("b2");
      advance(4 * HOUR - 1);
      watchdog.resumeFromHumanApproval("b2");
      expect(timeouts).toHaveLength(0);
      expect(watchdog.waiting).toBe(true);

      // A third pause gets exact 1ms before triggering the 24h wall-clock cap.
      watchdog.pauseForHumanApproval("b3");
      expect(timeouts).toHaveLength(0);
      advance(1);
      expect(timeouts).toHaveLength(1);
      expect(timeouts[0]!.idleTimeoutMs).toBe(24 * HOUR);
      watchdog.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("enforces remaining pause budget and leaks zero timers when a token is held across working and waiting_background transitions", () => {
    const HOUR = 60 * 60_000;
    let nowMs = 90_000_000;
    const timeouts: WaitingBackgroundTimeoutSnapshot[] = [];
    const liveTimers = new Map<number, { readonly delayMs: number }>();
    let nextTimerId = 0;

    const watchdog = new WaitingBackgroundWatchdog({
      idleTimeoutMs: 15 * 60_000,
      onTimeout: (snapshot) => timeouts.push(snapshot),
      now: () => nowMs,
      setTimer: (_cb, delayMs) => {
        const handle = { id: ++nextTimerId, delayMs };
        liveTimers.set(handle.id, handle);
        return handle as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimer: (timer) => {
        liveTimers.delete((timer as unknown as { id: number }).id);
      },
    });

    watchdog.observe({
      type: "status.changed",
      status: "waiting_background",
    });
    watchdog.pauseForHumanApproval("tok-held");
    expect(liveTimers.size).toBe(1);
    nowMs += 10 * HOUR;

    // Leaving waiting_background while token is still held clears timers without resetting pause origin.
    watchdog.observe({ type: "status.changed", status: "working" });
    expect(liveTimers.size).toBe(0);
    nowMs += 8 * HOUR;

    // Re-entering waiting_background arms only the remaining 6h wall-cap budget.
    watchdog.observe({
      type: "status.changed",
      status: "waiting_background",
    });
    expect(liveTimers.size).toBe(1);
    expect([...liveTimers.values()][0]!.delayMs).toBe(6 * HOUR);

    // Resuming at exact 24h cumulative pause fires immediately and clears all timers.
    nowMs += 6 * HOUR;
    watchdog.resumeFromHumanApproval("tok-held");
    expect(timeouts).toHaveLength(1);
    expect(timeouts[0]!.idleTimeoutMs).toBe(24 * HOUR);
    expect(liveTimers.size).toBe(0);
    watchdog.dispose();
  });

  it("fires pause-cap timeout on nonterminal status exit to working at exact 24h before wall timer dispatches", () => {
    const HOUR = 60 * 60_000;
    let nowMs = 95_000_000;
    const timeouts: WaitingBackgroundTimeoutSnapshot[] = [];
    const liveTimers = new Map<
      number,
      { readonly id: number; readonly delayMs: number; readonly cb: () => void }
    >();
    const allTimers: Array<{
      readonly id: number;
      readonly delayMs: number;
      readonly cb: () => void;
    }> = [];
    let nextTimerId = 0;

    const watchdog = new WaitingBackgroundWatchdog({
      idleTimeoutMs: 15 * 60_000,
      onTimeout: (snapshot) => timeouts.push(snapshot),
      now: () => nowMs,
      setTimer: (cb, delayMs) => {
        const handle = { id: ++nextTimerId, delayMs, cb };
        liveTimers.set(handle.id, handle);
        allTimers.push(handle);
        return handle as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimer: (timer) => {
        liveTimers.delete((timer as unknown as { id: number }).id);
      },
    });

    watchdog.observe({
      type: "status.changed",
      status: "waiting_background",
    });

    // Round 1: pause 20h, resume, 1s active.
    watchdog.pauseForHumanApproval("exit-r1");
    nowMs += 20 * HOUR;
    watchdog.resumeFromHumanApproval("exit-r1");
    nowMs += 1_000;

    // Round 2: pause 4h (cumulative reaches exact 24h), and nonterminal status.changed
    // ("working") arrives BEFORE the due wall-cap timer callback dispatches.
    watchdog.pauseForHumanApproval("exit-r2");
    const dueWallTimer = allTimers[allTimers.length - 1]!;
    expect(dueWallTimer.delayMs).toBe(4 * HOUR);

    nowMs += 4 * HOUR;
    watchdog.observe({ type: "status.changed", status: "working" });

    expect(timeouts).toHaveLength(1);
    expect(timeouts[0]!.idleTimeoutMs).toBe(24 * HOUR);
    expect(timeouts[0]!.idleDurationMs).toBe(24 * HOUR);
    expect(watchdog.waiting).toBe(false);
    expect(liveTimers.size).toBe(0);

    // Subsequent token release and late wall timer dispatch must not double-fire.
    watchdog.resumeFromHumanApproval("exit-r2");
    dueWallTimer.cb();
    expect(timeouts).toHaveLength(1);
    watchdog.dispose();

    // Verify normal nonterminal exit strictly before cap (24h - 1ms) does NOT time out,
    // and terminal run.completed at 24h disarms without firing a spurious timeout.
    const beforeCapTimeouts: WaitingBackgroundTimeoutSnapshot[] = [];
    const beforeLiveTimers = new Set<number>();
    let beforeNow = 100_000_000;
    let beforeId = 0;
    const beforeCapWatchdog = new WaitingBackgroundWatchdog({
      idleTimeoutMs: 15 * 60_000,
      onTimeout: (snapshot) => beforeCapTimeouts.push(snapshot),
      now: () => beforeNow,
      setTimer: () => {
        const id = ++beforeId;
        beforeLiveTimers.add(id);
        return id as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimer: (timer) => {
        beforeLiveTimers.delete(timer as unknown as number);
      },
    });
    beforeCapWatchdog.observe({
      type: "status.changed",
      status: "waiting_background",
    });
    beforeCapWatchdog.pauseForHumanApproval("before-cap");
    beforeNow += 24 * HOUR - 1;
    beforeCapWatchdog.observe({ type: "status.changed", status: "working" });
    expect(beforeCapTimeouts).toHaveLength(0);
    expect(beforeLiveTimers.size).toBe(0);

    // Re-enter waiting_background at 24h - 1ms, reach 24h, then observe terminal run.completed.
    beforeCapWatchdog.observe({
      type: "status.changed",
      status: "waiting_background",
    });
    beforeNow += 1;
    beforeCapWatchdog.observe({ type: "run.completed" });
    expect(beforeCapTimeouts).toHaveLength(0);
    expect(beforeLiveTimers.size).toBe(0);
    beforeCapWatchdog.dispose();
  });
});
