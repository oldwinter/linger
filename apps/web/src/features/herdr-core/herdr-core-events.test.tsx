import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createHerdrCoreClient, HerdrCoreApiError } from "./api";
import {
  applyHerdrCoreEvent,
  applyHerdrCoreSnapshot,
  deriveStatusFromTerminals,
  useHerdrCoreEvents,
} from "./herdr-core-events";
import { HerdrCoreWorkbench } from "./herdr-core-workbench";
import {
  createMockClient,
  deferred,
  sampleTerminal,
} from "./terminal-test-fixtures";
import type {
  HerdrCoreEventsHandlers,
  HerdrCoreStatusResponse,
  HerdrCoreTerminalsResponse,
} from "./types";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("P1-A: herdr-core SSE incremental state reducers", () => {
  it("applies snapshot, created, status, turn, title, labels, size, foreground, keep, finished, and removed events cleanly", () => {
    const initial: HerdrCoreTerminalsResponse = {
      terminals: [
        sampleTerminal({
          address: "t-done",
          state: "finished",
          exit_code: 0,
        }),
      ],
      machines: [{ name: "vps", connected: true }],
      hidden_finished: 0,
    };

    const t1 = sampleTerminal({
      address: "t1",
      state: "live",
      turn: 0,
      status: null,
    });
    const afterSnap = applyHerdrCoreSnapshot(
      initial,
      { seq: 1, terminals: [t1] },
      { includeFinished: true },
    );
    expect(afterSnap.machines).toHaveLength(1);
    expect(afterSnap.terminals.map((t) => t.address)).toEqual(["t1", "t-done"]);

    const afterWorking = applyHerdrCoreEvent(
      afterSnap,
      {
        seq: 2,
        terminal: "t1",
        type: "status",
        data: { reported: true, status: { state: "working", app: "codex" } },
      },
      { includeFinished: true },
    );
    expect(afterWorking.next?.terminals[0]?.status?.state).toBe("working");
    expect(afterWorking.next?.terminals[0]?.reported).toBe(true);

    const afterBlocked = applyHerdrCoreEvent(
      afterWorking.next,
      {
        seq: 3,
        terminal: "t1",
        type: "status",
        data: {
          reported: true,
          status: { state: "blocked", kind: "permission", app: "codex" },
        },
      },
      { includeFinished: true },
    );
    const afterTurn = applyHerdrCoreEvent(
      afterBlocked.next,
      {
        seq: 4,
        terminal: "t1",
        type: "turn",
        data: { state: "blocked", turn: 2 },
      },
      { includeFinished: true },
    );
    expect(afterTurn.next?.terminals[0]?.turn).toBe(2);
    expect(afterTurn.next?.terminals[0]?.status?.kind).toBe("permission");

    const afterTitle = applyHerdrCoreEvent(
      afterTurn.next,
      {
        seq: 5,
        terminal: "t1",
        type: "title",
        data: { title: "Reviewing PR" },
      },
      { includeFinished: true },
    );
    expect(afterTitle.next?.terminals[0]?.title).toBe("Reviewing PR");

    const afterSize = applyHerdrCoreEvent(
      afterTitle.next,
      { seq: 6, terminal: "t1", type: "size", data: { cols: 140, rows: 45 } },
      { includeFinished: true },
    );
    expect(afterSize.next?.terminals[0]?.cols).toBe(140);
    expect(afterSize.next?.terminals[0]?.rows).toBe(45);

    const afterFg = applyHerdrCoreEvent(
      afterSize.next,
      {
        seq: 7,
        terminal: "t1",
        type: "foreground",
        data: { cwd: "/tmp/sub", name: "codex", pid: 777 },
      },
      { includeFinished: true },
    );
    expect(afterFg.next?.terminals[0]?.foreground_cwd).toBe("/tmp/sub");

    const afterKeep = applyHerdrCoreEvent(
      afterFg.next,
      { seq: 8, terminal: "t1", type: "keep", data: { keep: true } },
      { includeFinished: true },
    );
    expect(afterKeep.next?.terminals[0]?.keep).toBe(true);

    // Finishing when includeFinished=false removes from live list and increments hidden_finished.
    const afterFinishedHidden = applyHerdrCoreEvent(
      afterKeep.next,
      {
        seq: 9,
        terminal: "t1",
        type: "finished",
        data: { exit_code: 0, reason: "exited" },
      },
      { includeFinished: false },
    );
    expect(afterFinishedHidden.next?.terminals.map((t) => t.address)).toEqual([
      "t-done",
    ]);
    expect(afterFinishedHidden.next?.hidden_finished).toBe(1);

    // Finishing when includeFinished=true keeps terminal marked finished.
    const afterFinishedShown = applyHerdrCoreEvent(
      afterKeep.next,
      {
        seq: 9,
        terminal: "t1",
        type: "finished",
        data: { exit_code: 0, reason: "exited" },
      },
      { includeFinished: true },
    );
    expect(afterFinishedShown.next?.terminals[0]?.state).toBe("finished");
    expect(afterFinishedShown.next?.terminals[0]?.status).toBeNull();

    // Removed deletes it outright.
    const afterRemoved = applyHerdrCoreEvent(
      afterFinishedShown.next,
      { seq: 10, terminal: "t1", type: "removed" },
      { includeFinished: true },
    );
    expect(afterRemoved.next?.terminals.map((t) => t.address)).toEqual([
      "t-done",
    ]);

    // Status counters derive accurately from current terminals.
    const baseStatus: HerdrCoreStatusResponse = {
      available: true,
      version: "0.1.21",
      core_id: "c1",
      core_name: "mac",
      pid: 1,
      uptime_ms: 1000,
      live_count: 0,
      finished_count: 0,
      blocked_count: 0,
      working_count: 0,
      machines: [],
    };
    const derived = deriveStatusFromTerminals(
      baseStatus,
      afterBlocked.next!.terminals,
    );
    expect(derived?.live_count).toBe(1);
    expect(derived?.blocked_count).toBe(1);
    expect(derived?.working_count).toBe(0);
    expect(derived?.finished_count).toBe(1);
  });

  it("parses chunked SSE frames in createHerdrCoreClient().subscribeEvents and classifies 404 as not_implemented", async () => {
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          encoder.encode(
            'event: snapshot\nid: 1\ndata: {"seq":1,"terminals":[]}\n\n',
          ),
        );
        controller.enqueue(
          encoder.encode(
            'event: event\nid: 2\ndata: {"seq":2,"terminal":"t1","type":"status","data":{"status":{"state":"done"}}}\n\n: keepalive\n\n',
          ),
        );
        controller.close();
      },
    });
    const fetchImpl = vi.fn(
      async () =>
        new Response(stream, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        }),
    );

    const client = createHerdrCoreClient({
      computerId: "comp-1",
      directBridge: {
        running: true,
        baseUrl: "http://127.0.0.1:41234/herdr-core",
        wsBaseUrl: "ws://127.0.0.1:41234/herdr-core",
        token: "secret-token",
        detection: {
          installed: true,
          running: true,
          binaryPath: "/usr/local/bin/hc",
          socketPath: "/tmp/hc.sock",
          session: "default",
          platform: "darwin",
          sharedCore: true,
          version: "0.1.21",
          installHint: "",
        },
      },
      fetchImpl,
    });

    const received: unknown[] = [];
    const onOpen = vi.fn();
    await client.subscribeEvents?.({
      onOpen,
      onMessage: (msg) => received.push(msg),
    });

    expect(onOpen).toHaveBeenCalledOnce();
    expect(fetchImpl).toHaveBeenCalledWith(
      "http://127.0.0.1:41234/herdr-core/events",
      expect.objectContaining({
        headers: expect.objectContaining({
          accept: "text/event-stream",
          authorization: "Bearer secret-token",
        }),
      }),
    );
    expect(received).toHaveLength(2);
    expect(received[0]).toMatchObject({ kind: "snapshot" });
    expect(received[1]).toMatchObject({
      kind: "event",
      event: { seq: 2, terminal: "t1", type: "status" },
    });

    // 404 classifies as not_implemented so relay fallback stops retrying cleanly.
    const notFoundClient = createHerdrCoreClient({
      computerId: "comp-1",
      fetchImpl: async () => new Response("Not found", { status: 404 }),
    });
    await expect(
      notFoundClient.subscribeEvents?.({ onMessage: vi.fn() }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof HerdrCoreApiError && err.kind === "not_implemented",
    );
  });
});

describe("P1-A: useHerdrCoreEvents live patching, polling pause, and rerender stability", () => {
  it("applies OSC 7501 working -> blocked -> done SSE patches instantly without refetching terminals", async () => {
    let activeHandlers: HerdrCoreEventsHandlers | null = null;
    const t1 = sampleTerminal({
      address: "t1",
      name: "agent-1",
      state: "live",
      status: null,
    });
    const listTerminals = vi.fn(async () => ({
      terminals: [t1],
      machines: [],
    }));
    const subscribeEvents = vi.fn(
      (handlers: HerdrCoreEventsHandlers, signal?: AbortSignal) =>
        new Promise<void>((resolve) => {
          activeHandlers = handlers;
          handlers.onOpen?.();
          handlers.onMessage({
            kind: "snapshot",
            snapshot: { seq: 1, terminals: [t1] },
          });
          signal?.addEventListener("abort", () => resolve());
        }),
    );

    const client = createMockClient({ listTerminals, subscribeEvents });
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <HerdrCoreWorkbench client={client} computerId="comp-1" />
      </QueryClientProvider>,
    );

    expect((await screen.findAllByText("agent-1")).length).toBeGreaterThan(0);
    await waitFor(() => expect(subscribeEvents).toHaveBeenCalledTimes(1));
    const listCallsAfterMount = listTerminals.mock.calls.length;

    // working -> blocked -> done arrives purely over SSE with ZERO listTerminals refetches.
    act(() => {
      activeHandlers?.onMessage({
        kind: "event",
        event: {
          seq: 2,
          terminal: "t1",
          type: "status",
          data: { reported: true, status: { state: "working", app: "Codex" } },
        },
      });
    });
    expect((await screen.findAllByText("Working")).length).toBeGreaterThan(0);
    expect(
      document.querySelector('[data-herdr-status="working"]'),
    ).not.toBeNull();

    act(() => {
      activeHandlers?.onMessage({
        kind: "event",
        event: {
          seq: 3,
          terminal: "t1",
          type: "status",
          data: {
            reported: true,
            status: { state: "blocked", kind: "permission", app: "Codex" },
          },
        },
      });
    });
    expect(
      (await screen.findAllByText("Needs attention")).length,
    ).toBeGreaterThan(0);
    expect(
      document.querySelector('[data-herdr-status="blocked"]'),
    ).not.toBeNull();

    act(() => {
      activeHandlers?.onMessage({
        kind: "event",
        event: {
          seq: 4,
          terminal: "t1",
          type: "status",
          data: { reported: true, status: { state: "done", app: "Codex" } },
        },
      });
    });
    expect((await screen.findAllByText("Done")).length).toBeGreaterThan(0);
    expect(document.querySelector('[data-herdr-status="done"]')).not.toBeNull();
    expect(listTerminals).toHaveBeenCalledTimes(listCallsAfterMount);
  });

  it("keeps SSE subscription stable across unrelated rerenders and stops retrying on not_implemented", async () => {
    const subscribeEvents = vi.fn(
      (_handlers: HerdrCoreEventsHandlers, signal?: AbortSignal) =>
        new Promise<void>((resolve) => {
          _handlers.onOpen?.();
          _handlers.onMessage({
            kind: "snapshot",
            snapshot: { seq: 1, terminals: [] },
          });
          signal?.addEventListener("abort", () => resolve());
        }),
    );
    const client = createMockClient({ subscribeEvents });
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    function Harness({ tick }: { readonly tick: number }) {
      const state = useHerdrCoreEvents({
        client,
        computerId: "comp-1",
        enabled: true,
        includeFinished: false,
        queryClient,
      });
      return (
        <div data-state={state} data-tick={tick}>
          {state}
        </div>
      );
    }

    const { rerender } = render(
      <QueryClientProvider client={queryClient}>
        <Harness tick={1} />
      </QueryClientProvider>,
    );
    await waitFor(() =>
      expect(screen.getByText("connected")).toBeInTheDocument(),
    );
    expect(subscribeEvents).toHaveBeenCalledTimes(1);

    // Rerendering parent props must NOT recreate the SSE subscription.
    rerender(
      <QueryClientProvider client={queryClient}>
        <Harness tick={2} />
      </QueryClientProvider>,
    );
    rerender(
      <QueryClientProvider client={queryClient}>
        <Harness tick={3} />
      </QueryClientProvider>,
    );
    expect(subscribeEvents).toHaveBeenCalledTimes(1);

    // A 404 / not_implemented client transitions to unsupported and never loops.
    const unsupportedSubscribe = vi.fn(async () => {
      throw new HerdrCoreApiError({
        status: 404,
        kind: "not_implemented",
        message: "Not found",
      });
    });
    const unsupportedClient = createMockClient({
      subscribeEvents: unsupportedSubscribe,
    });
    function UnsupportedHarness() {
      const state = useHerdrCoreEvents({
        client: unsupportedClient,
        computerId: "comp-2",
        enabled: true,
        includeFinished: false,
        queryClient,
      });
      return <div>{state}</div>;
    }
    render(
      <QueryClientProvider client={queryClient}>
        <UnsupportedHarness />
      </QueryClientProvider>,
    );
    await waitFor(() =>
      expect(screen.getByText("unsupported")).toBeInTheDocument(),
    );
    expect(unsupportedSubscribe).toHaveBeenCalledTimes(1);
  });
});

describe("SSE lifetime and ordering", () => {
  it.each([
    [404, "NOT_FOUND", "not_implemented"],
    [404, "LOCAL_COMPUTER_NOT_FOUND", "not_found"],
    [501, "HERDR_CORE_UNSUPPORTED", "not_implemented"],
    [503, "HERDR_CORE_UNAVAILABLE", "unavailable"],
  ] as const)(
    "classifies %i %s on the relay event route",
    async (status, code, kind) => {
      const fetchImpl = vi.fn(async () =>
        Response.json({ error: { code, message: "failure" } }, { status }),
      );
      const client = createHerdrCoreClient({ computerId: "comp-1", fetchImpl });
      await expect(
        client.subscribeEvents!({ onMessage: vi.fn() }),
      ).rejects.toMatchObject({ kind });
      expect(fetchImpl).toHaveBeenCalledWith(
        expect.stringMatching(/computers\/comp-1\/herdr-core\/events$/),
        expect.objectContaining({ credentials: "include" }),
      );
    },
  );
  it("does not accept HTML, comments or malformed snapshots as opened streams", async () => {
    for (const [mime, content] of [
      ["text/html", "<html>"],
      ["text/event-stream", ": keepalive\n\nevent: snapshot\ndata: {}\n\n"],
    ] as const) {
      const onOpen = vi.fn(),
        onMessage = vi.fn();
      const client = createHerdrCoreClient({
        computerId: "comp-1",
        fetchImpl: async () =>
          new Response(content, { headers: { "content-type": mime } }),
      });
      const result = client.subscribeEvents!({ onOpen, onMessage });
      if (mime === "text/html")
        await expect(result).rejects.toMatchObject({ kind: "unavailable" });
      else await result;
      expect(onOpen).not.toHaveBeenCalled();
      expect(onMessage).not.toHaveBeenCalled();
    }
  });
  it("ignores late GETs, stale recovery frames and detached controllers, but accepts a new core's low sequence", async () => {
    const streams: HerdrCoreEventsHandlers[] = [];
    const term = sampleTerminal({
      address: "t1",
      status: { state: "working" },
    });
    const delayed = deferred<HerdrCoreTerminalsResponse>();
    const client = createMockClient({
      listTerminals: vi
        .fn()
        .mockImplementationOnce(() => delayed.promise)
        .mockResolvedValue({
          terminals: [term],
          machines: [{ name: "remote" }],
          hidden_finished: 3,
        }),
      subscribeEvents: (handlers, signal) =>
        new Promise<void>((resolve) => {
          streams.push(handlers);
          signal?.addEventListener("abort", () => resolve());
        }),
    });
    const q = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const key = [
      "herdr-core",
      "terminals",
      "comp-1",
      client.transportMode,
      false,
    ];
    const statusKey = ["herdr-core", "status", "comp-1", client.transportMode];
    const get = () => q.getQueryData<HerdrCoreTerminalsResponse>(key);
    const view = render(
      <QueryClientProvider client={q}>
        <HerdrCoreWorkbench client={client} computerId="comp-1" />
      </QueryClientProvider>,
    );
    await waitFor(() => expect(streams).toHaveLength(1));
    const send = streams[0]!.onMessage;
    await act(async () => {
      send({ kind: "snapshot", snapshot: { seq: 10, terminals: [term] } });
      send({
        kind: "event",
        event: {
          seq: 11,
          type: "status",
          terminal: "t1",
          data: { status: { state: "blocked" } },
        },
      });
      send({
        kind: "event",
        event: {
          seq: 11,
          type: "status",
          terminal: "t1",
          data: { status: { state: "done" } },
        },
      });
      send({ kind: "missed", missed: { seq: 9, terminals: [] } });
      delayed.resolve({ terminals: [term], machines: [] });
    });
    expect(get()?.terminals[0]?.status?.state).toBe("blocked");
    expect(get()?.machines[0]?.name).toBe("remote");
    expect(q.getQueryData(statusKey)).toMatchObject({
      blocked_count: 1,
      finished_count: 3,
    });
    const prior = await client.getStatus();
    vi.mocked(client.getStatus).mockResolvedValue({
      ...prior,
      core_id: "restarted",
    });
    await act(async () => {
      window.dispatchEvent(new Event("online"));
      streams[1]!.onMessage({
        kind: "snapshot",
        snapshot: { seq: 1, terminals: [term] },
      });
      send({ kind: "snapshot", snapshot: { seq: 99, terminals: [] } });
    });
    expect(get()?.terminals[0]?.status?.state).toBe("working");
    expect(q.getQueryData(statusKey)).toMatchObject({
      core_id: "restarted",
      working_count: 1,
    });
    view.unmount();
  });
  it.each(["EOF", "503"] as const)(
    "backs off after %s before the first snapshot while polling continues",
    async (failure) => {
      vi.useFakeTimers();
      const subscribeEvents = vi.fn(
        async (handlers: HerdrCoreEventsHandlers) => {
          if (failure === "503")
            throw new HerdrCoreApiError({
              status: 503,
              kind: "unavailable",
              message: "offline",
            });
          handlers.onOpen?.();
        },
      );
      const client = createMockClient({ subscribeEvents });
      const q = new QueryClient({
        defaultOptions: { queries: { retry: false, gcTime: Infinity } },
      });
      const view = render(
        <QueryClientProvider client={q}>
          <HerdrCoreWorkbench client={client} computerId="comp-1" />
        </QueryClientProvider>,
      );
      const advance = async (ms: number) =>
        act(async () => {
          await vi.advanceTimersByTimeAsync(ms);
        });
      await advance(10);
      expect(subscribeEvents).toHaveBeenCalledTimes(1);
      await advance(1100);
      expect(subscribeEvents).toHaveBeenCalledTimes(2);
      await advance(4100);
      expect(subscribeEvents).toHaveBeenCalledTimes(4);
      expect(
        vi.mocked(client.listTerminals).mock.calls.length,
      ).toBeGreaterThanOrEqual(2);
      view.unmount();
      await advance(20_000);
      expect(subscribeEvents).toHaveBeenCalledTimes(4);
    },
  );
  it("polls until snapshot, times out a silent stream and resumes after heartbeat loss", async () => {
    vi.useFakeTimers();
    const streams: HerdrCoreEventsHandlers[] = [];
    const signals: AbortSignal[] = [];
    const client = createMockClient({
      subscribeEvents: (handlers, signal) =>
        new Promise<void>((resolve) => {
          streams.push(handlers);
          signals.push(signal!);
          handlers.onOpen?.();
          signal?.addEventListener("abort", () => resolve());
        }),
    });
    const q = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });
    const advance = async (ms: number) =>
      act(async () => {
        await vi.advanceTimersByTimeAsync(ms);
      });
    const view = render(
      <QueryClientProvider client={q}>
        <HerdrCoreWorkbench client={client} computerId="comp-1" />
      </QueryClientProvider>,
    );
    await advance(10);
    await advance(5_100);
    expect(
      vi.mocked(client.listTerminals).mock.calls.length,
    ).toBeGreaterThanOrEqual(2);
    await advance(15_600);
    expect(signals[0]!.aborted).toBe(true);
    expect(streams).toHaveLength(2);
    await act(async () =>
      streams[1]!.onMessage({
        kind: "snapshot",
        snapshot: { seq: 1, terminals: [] },
      }),
    );
    const count = vi.mocked(client.listTerminals).mock.calls.length;
    await advance(20_000);
    act(() => streams[1]!.onMessage({ kind: "heartbeat" }));
    await advance(20_000);
    expect(signals[1]!.aborted).toBe(false);
    expect(client.listTerminals).toHaveBeenCalledTimes(count);
    await advance(15_200);
    expect(signals[1]!.aborted).toBe(true);
    await advance(5_200);
    expect(vi.mocked(client.listTerminals).mock.calls.length).toBeGreaterThan(
      count,
    );
    view.unmount();
    expect(signals.every((signal) => signal.aborted)).toBe(true);
  });
  it("reduces the finished count on removal and includes hidden history", async () => {
    const status = await createMockClient().getStatus();
    const term = sampleTerminal({ address: "t1", state: "finished" });
    const before = deriveStatusFromTerminals(status, [term]);
    const removed = applyHerdrCoreEvent(
      { terminals: [term], machines: [] },
      { type: "removed", seq: 1, terminal: "t1" },
      { includeFinished: true },
    );
    expect(
      deriveStatusFromTerminals(before, removed.next!.terminals)
        ?.finished_count,
    ).toBe(0);
    expect(deriveStatusFromTerminals(before, [], 4)?.finished_count).toBe(4);
    expect(
      applyHerdrCoreEvent(
        { terminals: [], machines: [], hidden_finished: 4 },
        { type: "removed", seq: 2, terminal: "t2" },
        { includeFinished: false },
      ).next?.hidden_finished,
    ).toBe(3);
  });
});
