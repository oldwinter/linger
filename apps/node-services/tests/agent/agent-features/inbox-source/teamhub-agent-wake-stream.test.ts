import { describe, expect, it, vi } from "vitest";

import {
  CONTEXT_DISPATCH_CONCURRENCY,
  createTeamHubAgentWakeStream,
  parseContextChanged,
  parseContextHint,
  parseContextPrepareHint,
} from "../../../../src/agent/agent-features/inbox-source/teamhub-agent-wake-stream.js";

describe("TeamHub Agent wake stream", () => {
  it.each(["5xx", "timeout", "SESSION_EXPIRED"])(
    "keeps subsequent hints and reconcile on the same stream after %s",
    async (failure) => {
      const encoder = new TextEncoder();
      const onRunWake = vi.fn().mockImplementationOnce(() => {
        throw new Error(failure);
      });
      const onContextChanged = vi
        .fn()
        .mockRejectedValueOnce(new Error(failure));
      const onReconcile = vi.fn();
      const logger = { log: vi.fn(), child: vi.fn() };
      const cancelled = vi.fn();
      const fetch = vi.fn(
        async () =>
          new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(
                  encoder.encode(
                    [
                      'event: run.queued\ndata: {"context_key":"context-1"}\n\n',
                      'event: context.changed\ndata: {"context_key":"context-1","state_revision":"3"}\n\n',
                      'event: run.steered\ndata: {"context_key":"context-2"}\n\n',
                      'event: context.changed\ndata: {"context_key":"context-2","state_revision":"4"}\n\n',
                      "event: reconcile\ndata: {}\n\n",
                    ].join(""),
                  ),
                );
              },
              cancel: cancelled,
            }),
          ),
      );
      const handle = createTeamHubAgentWakeStream({
        baseUrl: "http://teamhub.test",
        serviceToken: "service-token",
        fetch,
        logger,
        onRunWake,
        onContextChanged,
        onReconcile,
      });
      try {
        handle.start();
        await vi.waitFor(() => expect(onReconcile).toHaveBeenCalledOnce());
        expect(onRunWake.mock.calls).toEqual([
          ["context-1", "queued"],
          ["context-2", "steered"],
        ]);
        expect(onContextChanged).toHaveBeenCalledTimes(2);
        expect(fetch).toHaveBeenCalledOnce();
        expect(cancelled).not.toHaveBeenCalled();
        expect(
          logger.log.mock.calls.filter(
            (call) => call[1] === "agent_wake_stream.hint_failed",
          ),
        ).toHaveLength(2);
      } finally {
        await handle.close();
      }
    },
  );

  it("hands context.prepare straight to the presence callback", async () => {
    const encoder = new TextEncoder();
    const onContextPrepare = vi.fn(() => {
      throw new Error("manager closed");
    });
    const onContextChanged = vi.fn();
    const onReconcile = vi.fn();
    const log = vi.fn();
    const fetch = vi.fn(
      async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(
                encoder.encode(
                  [
                    'event: context.prepare\ndata: {"context_key":"context-1"}\n\n',
                    'event: context.prepare\ndata: {"context_key":""}\n\n',
                    "event: reconcile\ndata: {}\n\n",
                  ].join(""),
                ),
              );
            },
          }),
        ),
    );
    const handle = createTeamHubAgentWakeStream({
      baseUrl: "http://teamhub.test",
      serviceToken: "service-token",
      fetch,
      logger: { log, child: vi.fn() },
      onRunWake: vi.fn(),
      onContextChanged,
      onContextPrepare,
      onReconcile,
    });
    try {
      handle.start();
      await vi.waitFor(() => expect(onReconcile).toHaveBeenCalledOnce());
      expect(onContextPrepare.mock.calls).toEqual([["context-1"]]);
      expect(onContextChanged).not.toHaveBeenCalled();
      // A throwing callback is contained and logged; the stream keeps going.
      expect(log).toHaveBeenCalledWith(
        "warn",
        "agent_wake_stream.hint_failed",
        expect.objectContaining({ event: "context.prepare" }),
      );
    } finally {
      await handle.close();
    }
  });

  it("parses warm_prefix on context.prepare conservatively", async () => {
    expect(parseContextPrepareHint('{"context_key":"ctx-1"}')).toEqual({
      contextKey: "ctx-1",
      warmPrefix: false,
    });
    expect(
      parseContextPrepareHint('{"context_key":"ctx-1","warm_prefix":true}'),
    ).toEqual({
      contextKey: "ctx-1",
      warmPrefix: true,
    });
    expect(
      parseContextPrepareHint('{"context_key":"ctx-1","warm_prefix":false}'),
    ).toEqual({
      contextKey: "ctx-1",
      warmPrefix: false,
    });
    expect(
      parseContextPrepareHint('{"context_key":"ctx-1","warm_prefix":"yes"}'),
    ).toEqual({
      contextKey: "ctx-1",
      warmPrefix: false,
    });

    const encoder = new TextEncoder();
    const onContextPrepare = vi.fn();
    const onReconcile = vi.fn();
    const fetch = vi.fn(
      async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(
                encoder.encode(
                  [
                    'event: context.prepare\ndata: {"context_key":"ctx-browse"}\n\n',
                    'event: context.prepare\ndata: {"context_key":"ctx-compose","warm_prefix":true}\n\n',
                    'event: context.prepare\ndata: {"context_key":"ctx-nonbool","warm_prefix":"true"}\n\n',
                    "event: reconcile\ndata: {}\n\n",
                  ].join(""),
                ),
              );
            },
          }),
        ),
    );
    const handle = createTeamHubAgentWakeStream({
      baseUrl: "http://teamhub.test",
      serviceToken: "service-token",
      fetch,
      logger: { log: vi.fn(), child: vi.fn() },
      onRunWake: vi.fn(),
      onContextChanged: vi.fn(),
      onContextPrepare,
      onReconcile,
    });
    try {
      handle.start();
      await vi.waitFor(() => expect(onReconcile).toHaveBeenCalledOnce());
      expect(onContextPrepare.mock.calls).toEqual([
        ["ctx-browse"],
        ["ctx-compose", { warmPrefix: true }],
        ["ctx-nonbool"],
      ]);
    } finally {
      await handle.close();
    }
  });

  it("hands task.claimable straight to the Task callback", async () => {
    const encoder = new TextEncoder();
    const onTaskClaimable = vi.fn();
    const onContextChanged = vi.fn();
    const onReconcile = vi.fn();
    const fetch = vi.fn(
      async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(
                encoder.encode(
                  [
                    "event: task.claimable\ndata: {}\n\n",
                    "event: task.claimable\ndata: {}\n\n",
                    "event: reconcile\ndata: {}\n\n",
                  ].join(""),
                ),
              );
            },
          }),
        ),
    );
    const handle = createTeamHubAgentWakeStream({
      baseUrl: "http://teamhub.test",
      serviceToken: "service-token",
      fetch,
      logger: { log: vi.fn(), child: vi.fn() },
      onRunWake: vi.fn(),
      onContextChanged,
      onTaskClaimable,
      onReconcile,
    });
    try {
      handle.start();
      await vi.waitFor(() => expect(onReconcile).toHaveBeenCalledOnce());
      expect(onTaskClaimable).toHaveBeenCalledTimes(2);
      expect(onContextChanged).not.toHaveBeenCalled();
    } finally {
      await handle.close();
    }
  });

  it("hands task.progress straight to the Task progress callback", async () => {
    const encoder = new TextEncoder();
    const onTaskProgress = vi.fn();
    const onContextChanged = vi.fn();
    const onReconcile = vi.fn();
    const fetch = vi.fn(
      async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(
                encoder.encode(
                  [
                    'event: task.progress\ndata: {"context_key":"meta-context-1"}\n\n',
                    'event: task.progress\ndata: {"context_key":""}\n\n',
                    "event: reconcile\ndata: {}\n\n",
                  ].join(""),
                ),
              );
            },
          }),
        ),
    );
    const handle = createTeamHubAgentWakeStream({
      baseUrl: "http://teamhub.test",
      serviceToken: "service-token",
      fetch,
      logger: { log: vi.fn(), child: vi.fn() },
      onRunWake: vi.fn(),
      onContextChanged,
      onTaskProgress,
      onReconcile,
    });
    try {
      handle.start();
      await vi.waitFor(() => expect(onReconcile).toHaveBeenCalledOnce());
      expect(onTaskProgress.mock.calls).toEqual([["meta-context-1"]]);
      expect(onContextChanged).not.toHaveBeenCalled();
    } finally {
      await handle.close();
    }
  });

  it("reports each connection transition once and not for failed reconnects", async () => {
    const onConnectionChanged = vi.fn();
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.close();
            },
          }),
        ),
      )
      .mockResolvedValue(new Response("unavailable", { status: 503 }));
    const handle = createTeamHubAgentWakeStream({
      baseUrl: "http://teamhub.test",
      serviceToken: "service-token",
      fetch,
      logger: { log: vi.fn(), child: vi.fn() },
      onRunWake: vi.fn(),
      onContextChanged: vi.fn(),
      onReconcile: vi.fn(),
      onConnectionChanged,
    });
    // The reconnect backoff runs on the fake clock: 1 s, then 2 s.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      handle.start();
      await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
      await vi.advanceTimersByTimeAsync(1_000);
      await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
      await vi.advanceTimersByTimeAsync(2_000);
      await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(3));
      expect(onConnectionChanged.mock.calls).toEqual([[true], [false]]);
    } finally {
      await handle.close();
      vi.useRealTimers();
    }
  });

  it("accepts only a Context key on body-free hints", () => {
    expect(parseContextHint('{"context_key":"context-1"}')).toBe("context-1");
    for (const data of [
      "[]",
      "{}",
      '{"context_key":""}',
      '{"context_key":"context-1\\n"}',
      '{"context_key":7}',
    ])
      expect(() => parseContextHint(data)).toThrow();
  });

  it("validates Context refresh hints independently of run hints", () => {
    expect(
      parseContextChanged('{"context_key":"context-1","state_revision":"12"}'),
    ).toEqual({ contextKey: "context-1", stateRevision: "12" });
    for (const data of [
      "[]",
      "{}",
      '{"context_key":""}',
      '{"context_key":"context-1"}',
      '{"context_key":"context-1","state_revision":"0"}',
      '{"context_key":"context-1","state_revision":12}',
    ])
      expect(() => parseContextChanged(data)).toThrow();
  });

  it("dispatches fragmented messages and every repeated run hint", async () => {
    const encoder = new TextEncoder();
    const onRunWake = vi.fn();
    const onReconcile = vi.fn();
    const handle = createTeamHubAgentWakeStream({
      baseUrl: "http://teamhub.test/",
      serviceToken: "service-token",
      onContextChanged: vi.fn(),
      onRunWake,
      onReconcile,
      fetch: vi.fn(
        async () =>
          new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(
                  encoder.encode(
                    'event: reconcile\r\ndata: {}\r\n\r\nevent: run.queued\ndata: {"context_key":',
                  ),
                );
                controller.enqueue(
                  encoder.encode(
                    '"context-1"}\n\nevent: run.queued\ndata: {"context_key":"context-1"}\n\n',
                  ),
                );
                controller.close();
              },
            }),
          ),
      ),
    });
    try {
      handle.start();
      await vi.waitFor(() => expect(onRunWake).toHaveBeenCalledTimes(2));
      expect(onReconcile).toHaveBeenCalledOnce();
      expect(onRunWake.mock.calls).toEqual([
        ["context-1", "queued"],
        ["context-1", "queued"],
      ]);
    } finally {
      await handle.close();
    }
  });

  it("ignores one malformed event while delivering the following wake on the same connection", async () => {
    const encoder = new TextEncoder();
    const onRunWake = vi.fn();
    const fetch = vi.fn(
      async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(
                encoder.encode(
                  'event: run.queued\ndata: {bad-json\n\nevent: run.queued\ndata: {"context_key":"context-healthy"}\n\n',
                ),
              );
            },
          }),
        ),
    );
    const handle = createTeamHubAgentWakeStream({
      baseUrl: "http://teamhub.test",
      serviceToken: "service-token",
      fetch,
      onContextChanged: vi.fn(),
      onRunWake,
      onReconcile() {},
    });
    try {
      handle.start();
      await vi.waitFor(() => expect(onRunWake).toHaveBeenCalledOnce());
      expect(onRunWake).toHaveBeenCalledWith("context-healthy", "queued");
      expect(fetch).toHaveBeenCalledOnce();
    } finally {
      await handle.close();
    }
  });

  it("reconnects after a lost heartbeat and requests reconciliation again", async () => {
    vi.useFakeTimers();
    const encoder = new TextEncoder();
    const cancellations = vi.fn();
    const onReconcile = vi.fn();
    const fetch = vi.fn(
      async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(
                encoder.encode("event: reconcile\ndata: {}\n\n"),
              );
            },
            cancel: cancellations,
          }),
        ),
    );
    const handle = createTeamHubAgentWakeStream({
      baseUrl: "http://teamhub.test",
      serviceToken: "service-token",
      fetch,
      onContextChanged() {},
      onRunWake() {},
      onReconcile,
    });
    try {
      handle.start();
      await vi.advanceTimersByTimeAsync(45_000);
      expect(cancellations).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(onReconcile).toHaveBeenCalledTimes(2);
      expect(fetch).toHaveBeenCalledWith(
        "http://teamhub.test/v0/agent-runtime/wakes",
        expect.objectContaining({
          headers: {
            accept: "text/event-stream",
            authorization: "Bearer service-token",
          },
        }),
      );
    } finally {
      await handle.close();
      vi.useRealTimers();
    }
  });

  it("dispatches up to 20 distinct contexts concurrently while serializing same-context hints", async () => {
    expect(CONTEXT_DISPATCH_CONCURRENCY).toBe(20);
    const encoder = new TextEncoder();
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const gates = new Map<string, () => void>();
    const activeByContext = new Map<string, number>();
    const maxByContext = new Map<string, number>();
    const completedByContext = new Map<string, string[]>();
    let activeTotal = 0;
    let peakTotal = 0;

    const onContextChanged = vi.fn(
      async (contextKey: string, stateRevision: string) => {
        const ctxActive = (activeByContext.get(contextKey) ?? 0) + 1;
        activeByContext.set(contextKey, ctxActive);
        maxByContext.set(
          contextKey,
          Math.max(maxByContext.get(contextKey) ?? 0, ctxActive),
        );
        peakTotal = Math.max(peakTotal, ++activeTotal);
        await new Promise<void>((resolve) => {
          gates.set(`${contextKey}@${stateRevision}`, resolve);
        });
        activeTotal -= 1;
        activeByContext.set(
          contextKey,
          (activeByContext.get(contextKey) ?? 1) - 1,
        );
        const history = completedByContext.get(contextKey) ?? [];
        history.push(stateRevision);
        completedByContext.set(contextKey, history);
      },
    );

    const handle = createTeamHubAgentWakeStream({
      baseUrl: "http://teamhub.test",
      serviceToken: "service-token",
      fetch: async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(source) {
              controller = source;
            },
          }),
        ),
      logger: { log: vi.fn(), child: vi.fn() },
      onRunWake: vi.fn(),
      onContextChanged,
      onReconcile: vi.fn(),
    });

    try {
      handle.start();
      await vi.waitFor(() => expect(controller).toBeDefined());

      // Send 25 distinct contexts plus two follow-up revisions for context-1
      // while context-1 is busy.
      const events = [
        ...Array.from(
          { length: 25 },
          (_, index) =>
            `event: context.changed\ndata: {"context_key":"context-${index + 1}","state_revision":"1"}\n\n`,
        ),
        'event: context.changed\ndata: {"context_key":"context-1","state_revision":"2"}\n\n',
        'event: context.changed\ndata: {"context_key":"context-1","state_revision":"3"}\n\n',
      ];
      controller.enqueue(encoder.encode(events.join("")));

      await vi.waitFor(() =>
        expect(onContextChanged).toHaveBeenCalledTimes(20),
      );
      expect(peakTotal).toBe(20);
      expect(activeTotal).toBe(20);
      expect(maxByContext.get("context-1")).toBe(1);
      expect(gates.has("context-21@1")).toBe(false);
      expect(gates.has("context-1@2")).toBe(false);
      expect(gates.has("context-1@3")).toBe(false);

      // Release context-1 rev 1: next queued slot should start without running
      // context-1 concurrently with itself; superseded rev 2 must be coalesced.
      gates.get("context-1@1")!();
      await vi.waitFor(() =>
        expect(onContextChanged).toHaveBeenCalledTimes(21),
      );
      expect(maxByContext.get("context-1")).toBe(1);

      // Drain all remaining gates until every context and context-1 rev 3 finish.
      await vi.waitFor(() => {
        for (const [key, release] of [...gates]) {
          gates.delete(key);
          release();
        }
        expect(onContextChanged).toHaveBeenCalledTimes(26);
      });

      expect(peakTotal).toBe(20);
      for (const maxConcurrent of maxByContext.values()) {
        expect(maxConcurrent).toBe(1);
      }
      expect(completedByContext.get("context-1")).toEqual(["1", "3"]);
    } finally {
      for (const release of gates.values()) release();
      await handle.close();
    }
  });

  it.each(["during", "after"])(
    "observes a final drop %s the first overflow reconcile, even after drain",
    async (when) => {
      let finish!: () => void;
      const first = new Promise<void>((resolve) => {
        finish = resolve;
      });
      let visible = 0;
      let revision = 1;
      const reconcile = vi.fn(async () => {
        const snapshot = revision;
        if (snapshot === 1) await first;
        visible = snapshot;
      });
      const capacity = CONTEXT_DISPATCH_CONCURRENCY + 256;
      const stream = saturatedStream(reconcile);
      try {
        await stream.send(capacity + 1);
        expect(stream.changed).toHaveBeenCalledTimes(
          CONTEXT_DISPATCH_CONCURRENCY,
        );
        expect(reconcile).toHaveBeenCalledOnce();
        if (when === "after") {
          finish();
          await vi.advanceTimersByTimeAsync(0);
          expect(visible).toBe(1);
        }
        revision = 2;
        await stream.send(1);
        if (when === "during") await vi.advanceTimersByTimeAsync(1_500);
        expect(reconcile).toHaveBeenCalledOnce();
        finish();
        stream.release();
        await vi.advanceTimersByTimeAsync(1_000);
        expect(stream.changed).toHaveBeenCalledTimes(capacity);
        expect(stream.peak()).toBe(CONTEXT_DISPATCH_CONCURRENCY);
        expect(visible).toBe(2);
        expect(reconcile).toHaveBeenCalledTimes(2);
      } finally {
        finish();
        await stream.close();
      }
    },
  );

  it("limits sustained overflow to one scan per second and catches up without draining", async () => {
    let revision = 0;
    let visible = -1;
    const reconcile = vi.fn(async () => {
      visible = revision;
    });
    const stream = saturatedStream(reconcile);
    try {
      await stream.send(CONTEXT_DISPATCH_CONCURRENCY + 256 + 1);
      for (let burst = 1; burst <= 35; burst++) {
        await vi.advanceTimersByTimeAsync(100);
        revision = burst;
        await stream.send(10);
        expect(reconcile).toHaveBeenCalledTimes(1 + Math.floor(burst / 10));
      }
      await vi.advanceTimersByTimeAsync(2_000);
      expect(reconcile).toHaveBeenCalledTimes(5);
      expect(visible).toBe(35);
      expect(stream.changed).toHaveBeenCalledTimes(
        CONTEXT_DISPATCH_CONCURRENCY,
      );
    } finally {
      await stream.close();
    }
  });

  it("retains overflow across disconnect and respects failed scan backoff and shutdown", async () => {
    const reconcile = vi.fn().mockRejectedValue(new Error("unavailable"));
    const stream = saturatedStream(reconcile);
    try {
      await stream.send(CONTEXT_DISPATCH_CONCURRENCY + 256 + 2);
      stream.disconnect();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(reconcile).toHaveBeenCalledTimes(2);
      await stream.send(10);
      await vi.advanceTimersByTimeAsync(1_999);
      expect(reconcile).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(reconcile).toHaveBeenCalledTimes(3);
      await stream.send(1);
      await stream.stop();
      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(reconcile).toHaveBeenCalledTimes(3);
      expect(stream.changed).toHaveBeenCalledTimes(
        CONTEXT_DISPATCH_CONCURRENCY,
      );
    } finally {
      await stream.close();
    }
  });

  it("backs off a failing reconcile and resets after a success", async () => {
    vi.useFakeTimers();
    const encoder = new TextEncoder();
    const failure = new Error("TeamHub unavailable");
    const onReconcile = vi.fn().mockRejectedValue(failure);
    const fetch = vi.fn(
      async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(
                encoder.encode("event: reconcile\ndata: {}\n\n"),
              );
            },
          }),
        ),
    );
    const handle = createTeamHubAgentWakeStream({
      baseUrl: "http://teamhub.test",
      serviceToken: "service-token",
      fetch,
      logger: { log: vi.fn(), child: vi.fn() },
      onContextChanged() {},
      onRunWake() {},
      onReconcile,
    });
    const expectRetryAfter = async (delayMs: number) => {
      const calls = onReconcile.mock.calls.length;
      await vi.advanceTimersByTimeAsync(delayMs - 1);
      expect(onReconcile).toHaveBeenCalledTimes(calls);
      await vi.advanceTimersByTimeAsync(1);
      expect(onReconcile).toHaveBeenCalledTimes(calls + 1);
    };
    try {
      handle.start();
      await vi.advanceTimersByTimeAsync(0);
      expect(onReconcile).toHaveBeenCalledTimes(1);
      for (const delayMs of [
        1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000,
      ])
        await expectRetryAfter(delayMs);
      onReconcile.mockResolvedValueOnce(undefined).mockRejectedValue(failure);
      await expectRetryAfter(30_000);
      // A heartbeat reconnect requests the next reconcile; its failure
      // starts the backoff again from the base delay.
      const succeeded = onReconcile.mock.calls.length;
      while (onReconcile.mock.calls.length === succeeded)
        await vi.advanceTimersByTimeAsync(1_000);
      await expectRetryAfter(1_000);
      await expectRetryAfter(2_000);
    } finally {
      await handle.close();
      vi.useRealTimers();
    }
  });
});

function saturatedStream(onReconcile: () => Promise<void>) {
  vi.useFakeTimers();
  let release!: () => void;
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  let active = 0;
  let peak = 0;
  const changed = vi.fn(async () => {
    peak = Math.max(peak, ++active);
    await blocked;
    active--;
  });
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const handle = createTeamHubAgentWakeStream({
    baseUrl: "http://teamhub.test",
    serviceToken: "service-token",
    fetch: async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(source) {
            controller = source;
          },
        }),
      ),
    logger: { log: vi.fn(), child: vi.fn() },
    onRunWake() {},
    onContextChanged: changed,
    onReconcile,
  });
  handle.start();
  let id = 0;
  const stop = () => {
    const closing = handle.close();
    release();
    return closing;
  };
  return {
    changed,
    release,
    peak: () => peak,
    stop,
    disconnect: () => controller.close(),
    async send(count: number) {
      const events = Array.from(
        { length: count },
        () =>
          `event: context.changed\ndata: {"context_key":"context-${++id}","state_revision":"1"}\n\n`,
      );
      controller.enqueue(new TextEncoder().encode(events.join("")));
      await vi.advanceTimersByTimeAsync(0);
    },
    async close() {
      await stop();
      vi.useRealTimers();
    },
  };
}
