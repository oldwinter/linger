import { afterEach, describe, expect, it, vi } from "vitest";

import { silentLog } from "../test-support.js";
import { createInMemoryHerdrCore } from "./framed-core-fixture.js";
import { HerdrCoreLocalBridge } from "./local-bridge.js";

describe("terminal conversations on the local bridge", () => {
  const cleanups: (() => Promise<void>)[] = [];
  afterEach(async () => {
    for (const stop of cleanups.splice(0).reverse()) await stop();
  });

  it("adds a daemon conversation only to opted-in local reads and preserves the screen on failure", async () => {
    const screen = { text: "raw", complete: true, how: "screen", why: null };
    const mock = createInMemoryHerdrCore({ onRpc: () => screen });
    const data = {
      agent: "pi",
      entries: [{ id: "1", kind: "assistant", text: "Hello" }],
    };
    const requestDaemon = vi.fn(async () => ({
      status: 200,
      body: { ok: true, data },
    }));
    const bridge = new HerdrCoreLocalBridge({
      requestDaemon,
      dialTargetOverride: () => ({ connectTransport: mock.connectTransport }),
      log: silentLog,
    });
    const port = await bridge.start();
    cleanups.push(() => bridge.stop());
    const read = async (query: string) => {
      const response = await fetch(
        `http://127.0.0.1:${port}/herdr-core/terminal/read?${query}`,
        { headers: { authorization: `Bearer ${bridge.token()}` } },
      );
      expect(response.status).toBe(200);
      return response.json();
    };
    expect(await read("address=t1")).toEqual(screen);
    expect(await read("address=remote%2Ft1&conversation_for=123")).toEqual(
      screen,
    );
    expect(requestDaemon).not.toHaveBeenCalled();
    expect(await read("address=t1&conversation_for=123")).toEqual({
      ...screen,
      conversation: data,
    });
    expect(requestDaemon).toHaveBeenCalledWith(
      "GET",
      "/herdr-core/conversation?address=t1&created_ms=123",
    );
    requestDaemon.mockRejectedValueOnce(new Error("offline"));
    expect(await read("address=t1&conversation_for=123")).toEqual(screen);
  });

  it.each(["send", "keys"])(
    "checks the entire blocked prompt before terminal.%s",
    async (methodName) => {
      const blocked = { created_ms: 1000, turn: 3, status_ms: 1200 };
      const input = vi.fn();
      const lookup = vi.fn();
      const mock = createInMemoryHerdrCore({
        onRpc(method, params) {
          if (method === "terminal.get") {
            lookup();
            return { ...blocked, state: "live", status: { state: "blocked" } };
          }
          if (method === `terminal.${methodName}`) input(params);
          return { turn: 3 };
        },
      });
      const bridge = new HerdrCoreLocalBridge({
        dialTargetOverride: () => ({ connectTransport: mock.connectTransport }),
        log: silentLog,
      });
      const port = await bridge.start();
      cleanups.push(() => bridge.stop());
      const isText = methodName === "send";
      const send = (stamp: number, created = 1000) =>
        fetch(`http://127.0.0.1:${port}/herdr-core/terminal/${methodName}`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${bridge.token()}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            address: "t1",
            ...(isText
              ? { text: "yes", if: "blocked", turn: 3 }
              : { keys: ["enter"] }),
            blocked: { ...blocked, status_ms: stamp, created_ms: created },
          }),
        });
      expect((await send(1100)).status).toBe(409);
      expect((await send(1200, 999)).status).toBe(409);
      expect(input).not.toHaveBeenCalled();
      expect((await send(1200)).status).toBe(200);
      expect(lookup).toHaveBeenCalledTimes(3);
      expect(input).toHaveBeenCalledTimes(1);
      expect(input).toHaveBeenCalledWith(
        isText
          ? { terminal: "t1", text: "yes", force: true }
          : { terminal: "t1", keys: ["enter"] },
      );
    },
  );
});
