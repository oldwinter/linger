import http from "node:http";

import { AirgapBlockedError } from "@linger/service-kit/airgap";
import { createJsonLogger } from "@linger/service-kit/node";
import { Agent } from "undici";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  clearNodeAirgapLedger,
  getNodeAirgapSnapshot,
  resetNodeAirgapForTest,
  setNodeAirgapEnabled,
} from "../../src/airgap-runtime.js";
import {
  closeSelfHostedDispatchers,
  fetchSelfHosted,
  resetSelfHostedDispatchersForTests,
  type SelfHostedLookup,
} from "../../src/channels/providers/selfhosted-url.js";
import { startChannelsService } from "../../src/channels/service.js";
import { startHttpHost } from "../../src/http-host.js";

interface TestHttpServer {
  readonly port: number;
  readonly url: string;
  readonly requests: string[];
  connectionCount(): number;
  openSocketCount(): number;
  close(): Promise<void>;
}

async function startTestServer(
  handler?: (req: http.IncomingMessage, res: http.ServerResponse) => void,
): Promise<TestHttpServer> {
  let connections = 0;
  let openSockets = 0;
  const requests: string[] = [];
  const activeSockets = new Set<import("node:net").Socket>();

  const server = http.createServer((req, res) => {
    const reqUrl = req.url ?? "/";
    requests.push(reqUrl);
    if (handler) {
      handler(req, res);
      return;
    }
    if (reqUrl === "/stream") {
      res.writeHead(200, {
        "content-type": "text/plain",
        "transfer-encoding": "chunked",
      });
      res.write("chunk-1:");
      const timer = setTimeout(() => {
        if (!res.writableEnded) {
          res.end("chunk-2");
        }
      }, 40);
      timer.unref?.();
      return;
    }
    if (reqUrl === "/slow") {
      const timer = setTimeout(() => {
        if (!res.writableEnded) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ slow: true }));
        }
      }, 2_000);
      timer.unref?.();
      return;
    }
    res.writeHead(200, {
      "content-type": "application/json",
      connection: "keep-alive",
    });
    res.end(JSON.stringify({ ok: true, path: reqUrl }));
  });

  server.on("connection", (socket) => {
    connections += 1;
    openSockets += 1;
    activeSockets.add(socket);
    socket.on("close", () => {
      openSockets -= 1;
      activeSockets.delete(socket);
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });

  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Expected numeric listening port");
  }

  return {
    port: address.port,
    url: `http://127.0.0.1:${String(address.port)}`,
    requests,
    connectionCount: () => connections,
    openSocketCount: () => openSockets,
    close: async () => {
      for (const socket of activeSockets) {
        socket.destroy();
      }
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    },
  };
}

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 2_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) {
      throw new Error("Timed out waiting for condition");
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function extractAgentDispatcher(init?: RequestInit): Agent | undefined {
  if (!init || !("dispatcher" in init)) return undefined;
  const candidate: unknown = init.dispatcher;
  return candidate instanceof Agent ? candidate : undefined;
}

function requestUrl(input: string | URL | Request): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.href;
  return input.url;
}

function captureFetchDispatchers(): {
  readonly dispatchers: Agent[];
  restore(): void;
} {
  const dispatchers: Agent[] = [];
  const realFetch = globalThis.fetch;
  const spy = vi
    .spyOn(globalThis, "fetch")
    .mockImplementation((input, init) => {
      const dispatcher = extractAgentDispatcher(init);
      if (dispatcher) {
        dispatchers.push(dispatcher);
      }
      return realFetch(input, init);
    });
  return {
    dispatchers,
    restore: () => spy.mockRestore(),
  };
}

function silentLogger() {
  return createJsonLogger({ service: "test", write: () => {} });
}

describe("fetchSelfHosted Undici Agent lifecycle and security invariants", () => {
  afterEach(async () => {
    vi.restoreAllMocks();
    resetNodeAirgapForTest();
    clearNodeAirgapLedger();
    await resetSelfHostedDispatchersForTests();
  });

  it("reuses a single bounded Agent across repeated successful requests and closes idle sockets on shutdown", async () => {
    const server = await startTestServer();
    const capture = captureFetchDispatchers();
    try {
      for (let i = 0; i < 6; i += 1) {
        const resp = await fetchSelfHosted(
          `${server.url}/api/v4/ping/${String(i)}`,
          { method: "GET" },
          true,
        );
        expect(resp.status).toBe(200);
        await expect(resp.json()).resolves.toEqual({
          ok: true,
          path: `/api/v4/ping/${String(i)}`,
        });
      }

      expect(capture.dispatchers).toHaveLength(6);
      const uniqueDispatchers = [...new Set(capture.dispatchers)];
      expect(uniqueDispatchers).toHaveLength(1);
      const shared = uniqueDispatchers[0]!;
      expect(shared).toBeInstanceOf(Agent);
      expect(shared.closed).toBe(false);
      expect(shared.destroyed).toBe(false);
      expect(server.connectionCount()).toBeLessThan(6);

      await closeSelfHostedDispatchers();
      expect(shared.closed).toBe(true);
      expect(shared.destroyed).toBe(true);
      await waitForCondition(() => server.openSocketCount() === 0);
      expect(server.openSocketCount()).toBe(0);
    } finally {
      capture.restore();
      await server.close();
    }
  });

  it("isolates public and private reusable Agents and caps the shared cache at 2 instances", async () => {
    const seenByMode = {
      public: [] as Agent[],
      private: [] as Agent[],
    };
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async (input, init) => {
        const url = requestUrl(input);
        const dispatcher = extractAgentDispatcher(init);
        if (dispatcher) {
          if (url.startsWith("https://93.184.216.34")) {
            seenByMode.public.push(dispatcher);
          } else {
            seenByMode.private.push(dispatcher);
          }
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      });

    try {
      for (let i = 0; i < 3; i += 1) {
        const pub = await fetchSelfHosted(
          `https://93.184.216.34/public/${String(i)}`,
          { method: "GET" },
          false,
        );
        await pub.json();
        const priv = await fetchSelfHosted(
          `http://127.0.0.1:41234/private/${String(i)}`,
          { method: "GET" },
          true,
        );
        await priv.json();
      }

      expect(fetchSpy).toHaveBeenCalledTimes(6);
      const uniquePublic = [...new Set(seenByMode.public)];
      const uniquePrivate = [...new Set(seenByMode.private)];
      expect(uniquePublic).toHaveLength(1);
      expect(uniquePrivate).toHaveLength(1);
      expect(uniquePublic[0]).not.toBe(uniquePrivate[0]);
      expect(new Set([...seenByMode.public, ...seenByMode.private]).size).toBe(
        2,
      );

      await closeSelfHostedDispatchers();
      expect(uniquePublic[0]!.closed).toBe(true);
      expect(uniquePublic[0]!.destroyed).toBe(true);
      expect(uniquePrivate[0]!.closed).toBe(true);
      expect(uniquePrivate[0]!.destroyed).toBe(true);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("keeps the shared Agent healthy across request aborts and transient network failures", async () => {
    const server = await startTestServer();
    const closedServer = await startTestServer();
    const closedPortUrl = closedServer.url;
    await closedServer.close();

    const capture = captureFetchDispatchers();
    try {
      const first = await fetchSelfHosted(
        `${server.url}/before-failure`,
        { method: "GET" },
        true,
      );
      await expect(first.json()).resolves.toEqual({
        ok: true,
        path: "/before-failure",
      });

      const ac = new AbortController();
      setTimeout(() => ac.abort(), 30);
      await expect(
        fetchSelfHosted(
          `${server.url}/slow`,
          { method: "GET", signal: ac.signal },
          true,
        ),
      ).rejects.toThrow();

      await expect(
        fetchSelfHosted(`${closedPortUrl}/refused`, { method: "GET" }, true),
      ).rejects.toThrow();

      const after = await fetchSelfHosted(
        `${server.url}/after-failure`,
        { method: "GET" },
        true,
      );
      await expect(after.json()).resolves.toEqual({
        ok: true,
        path: "/after-failure",
      });

      const uniqueDispatchers = [...new Set(capture.dispatchers)];
      expect(uniqueDispatchers).toHaveLength(1);
      expect(uniqueDispatchers[0]!.closed).toBe(false);
    } finally {
      capture.restore();
      await server.close();
    }
  });

  it("evicts idle keep-alive pools on Air-Gapped Mode activation and blocks keep-alive reuse at dispatch time", async () => {
    const server = await startTestServer();
    const capture = captureFetchDispatchers();
    try {
      const first = await fetchSelfHosted(
        `${server.url}/warm`,
        { method: "GET" },
        true,
      );
      await first.json();
      expect(capture.dispatchers).toHaveLength(1);
      const firstDispatcher = capture.dispatchers[0]!;
      expect(server.openSocketCount()).toBeGreaterThanOrEqual(1);

      // Activating Air-Gapped Mode immediately evicts and closes idle pools.
      setNodeAirgapEnabled(true, "desktop", false);
      await waitForCondition(
        () =>
          firstDispatcher.closed &&
          firstDispatcher.destroyed &&
          server.openSocketCount() === 0,
      );
      expect(firstDispatcher.closed).toBe(true);
      expect(firstDispatcher.destroyed).toBe(true);
      expect(server.openSocketCount()).toBe(0);

      // Re-enabling outbound creates a fresh reusable dispatcher.
      setNodeAirgapEnabled(false, "desktop", false);
      clearNodeAirgapLedger();
      const second = await fetchSelfHosted(
        `${server.url}/reconnected`,
        { method: "GET" },
        true,
      );
      await second.json();
      const secondDispatcher = capture.dispatchers[1]!;
      expect(secondDispatcher).not.toBe(firstDispatcher);
      expect(secondDispatcher.closed).toBe(false);
      const hitsBeforeBlock = server.requests.length;

      // Flipping Air-Gapped Mode ON after preflight must block dispatch even
      // when a live keep-alive socket is already open to the target origin.
      let blockedError: unknown;
      try {
        await fetchSelfHosted(
          `${server.url}/must-not-hit-wire`,
          { method: "GET", signal: AbortSignal.timeout(2_000) },
          true,
          undefined,
          undefined,
          () => {
            setNodeAirgapEnabled(true, "desktop", false);
          },
        );
      } catch (err) {
        blockedError = err;
      }

      expect(blockedError).toBeDefined();
      const cause = (blockedError as { cause?: { code?: string } })?.cause;
      expect(cause).toBeInstanceOf(AirgapBlockedError);
      expect(cause?.code).toBe("AIRGAP_BLOCKED");
      expect(server.requests).toHaveLength(hitsBeforeBlock);
      expect(getNodeAirgapSnapshot().blocked_count).toBeGreaterThanOrEqual(1);
      await waitForCondition(
        () => secondDispatcher.closed && secondDispatcher.destroyed,
      );
    } finally {
      capture.restore();
      await server.close();
    }
  });

  it("closes ephemeral custom-lookup Agents deterministically across success, streaming, body cancel, and abort", async () => {
    const server = await startTestServer();
    const capture = captureFetchDispatchers();
    const customLookup: SelfHostedLookup = async () => [
      { address: "127.0.0.1", family: 4 },
    ];
    const baseUrl = `http://custom.internal.test:${String(server.port)}`;

    try {
      // 1. Repeated JSON successes each close their ephemeral Agent cleanly.
      for (let i = 0; i < 3; i += 1) {
        const resp = await fetchSelfHosted(
          `${baseUrl}/ephemeral/${String(i)}`,
          { method: "GET" },
          true,
          undefined,
          customLookup,
        );
        await expect(resp.json()).resolves.toEqual({
          ok: true,
          path: `/ephemeral/${String(i)}`,
        });
      }

      // 2. Chunked streaming response completes before ephemeral Agent destroys.
      const streamResp = await fetchSelfHosted(
        `${baseUrl}/stream`,
        { method: "GET" },
        true,
        undefined,
        customLookup,
      );
      await expect(streamResp.text()).resolves.toBe("chunk-1:chunk-2");

      // 3. Cancelled streaming body still closes and destroys the ephemeral Agent.
      const cancelResp = await fetchSelfHosted(
        `${baseUrl}/stream`,
        { method: "GET" },
        true,
        undefined,
        customLookup,
      );
      await cancelResp.body?.cancel();

      // 4. Aborted request closes the ephemeral Agent immediately.
      const ac = new AbortController();
      setTimeout(() => ac.abort(), 30);
      await expect(
        fetchSelfHosted(
          `${baseUrl}/slow`,
          { method: "GET", signal: ac.signal },
          true,
          undefined,
          customLookup,
        ),
      ).rejects.toThrow();

      expect(capture.dispatchers).toHaveLength(6);
      await waitForCondition(() =>
        capture.dispatchers.every((d) => d.closed && d.destroyed),
      );
      expect(capture.dispatchers.every((d) => d.closed && d.destroyed)).toBe(
        true,
      );
    } finally {
      capture.restore();
      await server.close();
    }
  });

  it("preserves SSRF and connect-time DNS-rebinding protections while closing rejected dispatchers", async () => {
    const server = await startTestServer();
    const capture = captureFetchDispatchers();

    try {
      // HTTP on public mode, private HTTPS, and metadata addresses rejected before any dispatcher is used.
      await expect(
        fetchSelfHosted(`${server.url}/blocked`, { method: "GET" }, false),
      ).rejects.toMatchObject({ errorCode: "INVALID_URL" });
      await expect(
        fetchSelfHosted(
          `https://127.0.0.1:${String(server.port)}/blocked`,
          { method: "GET" },
          false,
        ),
      ).rejects.toMatchObject({ errorCode: "SSRF_BLOCKED" });
      await expect(
        fetchSelfHosted(
          "http://169.254.169.254/latest/meta-data",
          { method: "GET" },
          true,
        ),
      ).rejects.toMatchObject({ errorCode: "SSRF_BLOCKED" });
      expect(capture.dispatchers).toHaveLength(0);

      // DNS rebinding: preflight resolves public IP, connect-time lookup rebinds to loopback.
      let rebindCalls = 0;
      const rebindingLookup: SelfHostedLookup = async () => {
        rebindCalls += 1;
        if (rebindCalls === 1) {
          return [{ address: "93.184.216.34", family: 4 }];
        }
        return [{ address: "127.0.0.1", family: 4 }];
      };

      let rebindError: unknown;
      try {
        await fetchSelfHosted(
          `https://rebind.example.test:${String(server.port)}/secret`,
          { method: "GET", signal: AbortSignal.timeout(2_000) },
          false,
          undefined,
          rebindingLookup,
        );
      } catch (err) {
        rebindError = err;
      }
      expect(rebindError).toBeDefined();
      expect((rebindError as { cause?: { code?: string } })?.cause?.code).toBe(
        "SSRF_BLOCKED",
      );
      expect(rebindCalls).toBe(2);
      expect(server.requests).toHaveLength(0);
      expect(capture.dispatchers).toHaveLength(1);
      await waitForCondition(
        () =>
          capture.dispatchers[0]!.closed && capture.dispatchers[0]!.destroyed,
      );

      // Even with allowPrivateNetwork=true, connect-time rebinding to cloud metadata is blocked.
      let metadataCalls = 0;
      const metadataRebindLookup: SelfHostedLookup = async () => {
        metadataCalls += 1;
        if (metadataCalls === 1) {
          return [{ address: "127.0.0.1", family: 4 }];
        }
        return [{ address: "169.254.169.254", family: 4 }];
      };

      let metadataError: unknown;
      try {
        await fetchSelfHosted(
          `http://metadata.internal.test:${String(server.port)}/meta`,
          { method: "GET", signal: AbortSignal.timeout(2_000) },
          true,
          undefined,
          metadataRebindLookup,
        );
      } catch (err) {
        metadataError = err;
      }
      expect(metadataError).toBeDefined();
      expect(
        (metadataError as { cause?: { code?: string } })?.cause?.code,
      ).toBe("SSRF_BLOCKED");
      expect(metadataCalls).toBe(2);
      expect(server.requests).toHaveLength(0);
      await waitForCondition(
        () =>
          capture.dispatchers[1]!.closed && capture.dispatchers[1]!.destroyed,
      );
    } finally {
      capture.restore();
      await server.close();
    }
  });

  it("closes cached self-hosted dispatchers when the channels service stops", async () => {
    const server = await startTestServer();
    const capture = captureFetchDispatchers();
    const httpHost = await startHttpHost({ host: "127.0.0.1", port: 0 });
    const service = await startChannelsService({
      http: httpHost,
      logger: silentLogger(),
      requireAirgapSync: false,
    });
    try {
      const resp = await fetchSelfHosted(
        `${server.url}/service-shutdown`,
        { method: "GET" },
        true,
      );
      await resp.json();
      expect(capture.dispatchers).toHaveLength(1);
      expect(capture.dispatchers[0]!.closed).toBe(false);

      await service.stop();
      expect(capture.dispatchers[0]!.closed).toBe(true);
      expect(capture.dispatchers[0]!.destroyed).toBe(true);
      await waitForCondition(() => server.openSocketCount() === 0);
    } finally {
      capture.restore();
      await httpHost.close();
      await server.close();
    }
  });
});
