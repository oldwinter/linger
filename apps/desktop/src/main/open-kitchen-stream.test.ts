import { EventEmitter } from "node:events";
import os from "node:os";

import { afterEach, expect, it, vi } from "vitest";

import type { OpenKitchenSnapshot } from "../shared/open-kitchen-api.js";
import { OpenKitchenBridge } from "./open-kitchen.js";

const request = vi.hoisted(() => vi.fn());
vi.mock("node:http", () => ({ default: { request } }));

function stream() {
  const res = Object.assign(new EventEmitter(), {
    statusCode: 200,
    setEncoding: vi.fn(),
    resume: vi.fn(),
  });
  const req = Object.assign(new EventEmitter(), {
    end: vi.fn(),
    destroy: vi.fn(),
  });
  const send = (seq: number, legacy = false) => {
    const data = {
      available: true,
      daemon_instance_id: "demo",
      state_seq: seq,
      sessions: [],
      ...(!legacy && { human_takeover: { status: "idle" } }),
    };
    res.emit("data", `data: ${JSON.stringify(data)}\n\n`);
  };
  return { req, res, send };
}

function setup() {
  vi.useFakeTimers();
  const streams: ReturnType<typeof stream>[] = [];
  request.mockImplementation((_options, respond) => {
    const next = stream();
    streams.push(next);
    next.req.end.mockImplementation(() => respond(next.res));
    return next.req;
  });
  const bridge = new OpenKitchenBridge({
    resolveStateDirectory: () => os.tmpdir(),
    platform: "linux",
    isAirgapEnabled: () => false,
    resolveComputerUsePackState: async () => "installed",
    requestDaemon: async () => ({
      status: 200,
      body: {
        ok: true,
        data: { available: true, daemon_instance_id: "demo", state_seq: 2 },
      },
    }),
  });
  const received: OpenKitchenSnapshot[] = [];
  const start = () =>
    bridge.startEventStream((s) => {
      received.push(s);
      return true;
    });
  start();
  return { bridge, received, streams, start };
}

afterEach(() => {
  request.mockReset();
  vi.useRealTimers();
});

it("ignores retired stream events while the new renderer, PiP and GET are live", async () => {
  const { bridge, received, streams, start } = setup();
  const old = streams[0]!;
  bridge.stopEventStream();
  expect(old.req.destroy).toHaveBeenCalledOnce();
  start();
  const pip: boolean[] = [];
  const detach = bridge.addSnapshotListener((s) => pip.push(s.available));
  const current = streams[1]!;
  current.send(1);
  const pending = bridge.getState();
  old.req.emit("error", new Error("retired"));
  old.res.emit("end");
  old.send(99);
  expect(await pending).toMatchObject({ available: true, stateSeq: 2 });
  await vi.advanceTimersByTimeAsync(2000);
  current.send(3);
  expect(received.map((s) => s.stateSeq)).toEqual([1, 3]);
  expect(pip).toEqual([true, true]);
  expect(streams).toHaveLength(2);
  bridge.stopEventStream();
  expect(current.req.destroy).not.toHaveBeenCalled();
  detach();
  expect(current.req.destroy).toHaveBeenCalledOnce();
});

it("disconnects once per stream and cancels the pending retry on last close", async () => {
  const { bridge, received, streams } = setup();
  const first = streams[0]!;
  first.send(1);
  first.res.emit("error", new Error("disconnected"));
  first.req.emit("error", new Error("same failure"));
  await vi.advanceTimersByTimeAsync(1500);
  streams[1]!.send(2);
  expect(received.map((s) => s.available)).toEqual([true, false, true]);
  streams[1]!.res.emit("end");
  bridge.stopEventStream();
  await vi.advanceTimersByTimeAsync(2000);
  expect(streams).toHaveLength(2);
});

it("drops legacy enrichment that resolves after disconnect, including its cached pack state", async () => {
  const { bridge, received, streams } = setup();
  streams[0]!.send(1, true);
  streams[0]!.res.emit("end");
  await vi.advanceTimersByTimeAsync(1500);
  streams[1]!.send(2);
  expect(received.map((s) => s.available)).toEqual([false, true]);
  expect(received.at(-1)?.packState).toBeUndefined();
  bridge.stopEventStream();
});
