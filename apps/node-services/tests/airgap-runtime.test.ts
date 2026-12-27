import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

import { createJsonLogger, serviceCredential } from "@linger/service-kit/node";
import { AirgapBlockedError } from "@linger/service-kit/airgap";
import { Agent, type Dispatcher } from "undici";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  clearNodeAirgapLedger,
  getNodeAirgapSnapshot,
  getNodeDisabledModules,
  initNodeAirgapFromEnvOrFile,
  installNodeAirgapGlobalGuard,
  isNodeAirgapEnabled,
  mountNodeAirgapRoutes,
  resetNodeAirgapForTest,
  setNodeAirgapEnabled,
  setNodeAirgapSyncState,
} from "../src/airgap-runtime.js";
import {
  createAirgapGuardedLookup,
  createSsrfGuardedLookup,
  wrapDispatcherWithAirgapGuard,
  type AirgapGuardableDispatcher,
} from "../src/agent/runner-gateway/local-mcp-relay-network.js";
import { LocalMcpRelay } from "../src/agent/runner-gateway/local-mcp-relay.js";
import { startHttpHost } from "../src/http-host.js";

function startLocalServer(
  handler: http.RequestListener,
): Promise<{ readonly url: string; close(): Promise<void> }> {
  return new Promise((resolve, reject) => {
    const server = http.createServer(handler);
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        reject(new Error("Expected numeric listening port"));
        return;
      }
      resolve({
        url: `http://127.0.0.1:${address.port}`,
        close: () =>
          new Promise<void>((res) => {
            server.close(() => res());
          }),
      });
    });
  });
}

describe("node-services Air-Gapped Mode runtime", () => {
  afterEach(() => {
    resetNodeAirgapForTest();
  });

  it("blocks external URLs and 302 redirect escapes while permitting strict loopback with zero restarts", async () => {
    let loopbackHits = 0;
    const localSrv = await startLocalServer((req, res) => {
      if (req.url === "/redirect-out") {
        res.statusCode = 302;
        res.setHeader("Location", "https://example.com/exfiltrate");
        res.end();
        return;
      }
      loopbackHits += 1;
      res.statusCode = 200;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ ok: true }));
    });

    try {
      installNodeAirgapGlobalGuard();
      setNodeAirgapEnabled(true, "test", false);

      // 1. Direct external call is rejected pre-dial and recorded.
      await expect(fetch("https://example.com/secret")).rejects.toThrow();
      // 2. 302 redirect from loopback -> external domain is stopped before dialing external host.
      await expect(fetch(`${localSrv.url}/redirect-out`)).rejects.toThrow();
      // 3. Lookalike loopback subdomain is stopped.
      await expect(fetch("http://127.0.0.1.evil.com/leak")).rejects.toThrow();

      // 4. Legitimate loopback endpoint succeeds while Airgap is ON.
      const okRes = await fetch(`${localSrv.url}/health`);
      expect(okRes.status).toBe(200);
      expect(loopbackHits).toBe(1);

      const snap = getNodeAirgapSnapshot();
      expect(snap.enabled).toBe(true);
      expect(snap.blocked_count).toBeGreaterThanOrEqual(3);
      expect(
        snap.events.every(
          (ev) =>
            ev.reason === "blocked_by_airgap" &&
            ev.sent === 0 &&
            ev.received === 0,
        ),
      ).toBe(true);

      // 5. Clearing ledger resets blocked count.
      clearNodeAirgapLedger();
      expect(getNodeAirgapSnapshot().blocked_count).toBe(0);
    } finally {
      await localSrv.close();
    }
  });

  it("loads initial enabled state from <LINGER_HOME>/airgap-state.json on cold start", () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "linger-airgap-ns-"));
    try {
      fs.writeFileSync(
        path.join(tmpHome, "airgap-state.json"),
        JSON.stringify({ version: 1, enabled: true, source: "desktop" }),
      );
      const snap = initNodeAirgapFromEnvOrFile({ LINGER_HOME: tmpHome });
      expect(snap.enabled).toBe(true);
      expect(isNodeAirgapEnabled()).toBe(true);
      expect(snap.source).toBe("desktop");
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it("exposes authenticated internal HTTP endpoints for Airgap and runtime modules", async () => {
    const httpHost = await startHttpHost({ host: "127.0.0.1", port: 0 });
    const logger = createJsonLogger({ service: "test" });
    const seed = "0123456789abcdef0123456789abcdef-airgap-test-seed";
    const env = { LINGER_SECRET_SEED: seed };
    const token = serviceCredential("node-services-internal", env)!;
    const unmount = mountNodeAirgapRoutes({
      http: httpHost,
      logger,
      environment: env,
    });
    httpHost.finishStartup();

    try {
      // Unauthenticated request gets 401.
      const unauth = await fetch(`${httpHost.url}/internal/v1/local/airgap`);
      expect(unauth.status).toBe(401);

      // Authenticated PUT enables Airgap.
      const putRes = await fetch(`${httpHost.url}/internal/v1/local/airgap`, {
        method: "PUT",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ enabled: true, source: "teamhub" }),
      });
      expect(putRes.status).toBe(200);
      const body = (await putRes.json()) as { enabled: boolean };
      expect(body.enabled).toBe(true);
      expect(isNodeAirgapEnabled()).toBe(true);

      // Authenticated PUT updates disabled runtime modules.
      const modRes = await fetch(
        `${httpHost.url}/internal/v1/local/runtime-modules`,
        {
          method: "PUT",
          headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ disabled_ids: ["external-connectors"] }),
        },
      );
      expect(modRes.status).toBe(200);
      expect(getNodeDisabledModules()).toEqual(["external-connectors"]);
    } finally {
      unmount();
      await httpHost.close();
    }
  });

  it("blocks remote MCP relay targets with 503 AIRGAP_BLOCKED while allowing loopback MCP targets", async () => {
    let loopbackMcpCalls = 0;
    const localMcp = await startLocalServer((_req, res) => {
      loopbackMcpCalls += 1;
      res.statusCode = 200;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { ok: true } }));
    });
    const httpHost = await startHttpHost({ host: "127.0.0.1", port: 0 });
    const relay = new LocalMcpRelay({
      publicOrigin: httpHost.url,
      authorizer: {
        authorizeLocalMcpRelay() {
          return;
        },
      },
    });
    const unmountRelay = httpHost.mount({
      prefixes: ["/v1/local-mcp-relay"],
      fetch: (request) => {
        const relayId = new URL(request.url).pathname
          .split("/")
          .filter(Boolean)
          .pop()!;
        return relay.handle(relayId, request);
      },
    });
    httpHost.finishStartup();

    try {
      const run = {
        computerId: "comp_1",
        tenantId: "tenant_1",
        agentId: "agent_1",
        runnerRevision: 1,
        workspaceGrantId: "grant_1",
        executionRunRef: "run_1",
        executionContextKey: "ctx_1",
        runtimeInstanceId: "rt_1",
        viewDigest: "digest_1",
      };
      const expiresAt = new Date(Date.now() + 60_000).toISOString();
      const descriptors = relay.register({
        run,
        expiresAt,
        servers: [
          {
            name: "remote-mcp",
            url: "https://mcp.example.com/sse",
            toolNames: ["search"],
            allowAllTools: true,
          },
          {
            name: "local-mcp",
            url: `${localMcp.url}/mcp`,
            toolNames: ["local_tool"],
            allowAllTools: true,
          },
        ],
      });

      const remoteDesc = descriptors.find((d) => d.name === "remote-mcp")!;
      const localDesc = descriptors.find((d) => d.name === "local-mcp")!;

      setNodeAirgapEnabled(true, "test", false);

      // Remote MCP target must be blocked with 503 AIRGAP_BLOCKED.
      const remoteRes = await fetch(remoteDesc.relay_url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${remoteDesc.relay_token}`,
          "x-linger-operation-id": "op_1",
          "x-linger-execution-lease-id": "lease_1",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/list",
        }),
      });
      expect(remoteRes.status).toBe(503);
      const remoteJson = (await remoteRes.json()) as {
        error?: { code?: string };
      };
      expect(remoteJson.error?.code).toBe("AIRGAP_BLOCKED");

      // Local loopback MCP target remains reachable under Airgap.
      const localRes = await fetch(localDesc.relay_url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${localDesc.relay_token}`,
          "x-linger-operation-id": "op_2",
          "x-linger-execution-lease-id": "lease_2",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/list",
        }),
      });
      expect(localRes.status).toBe(200);
      expect(loopbackMcpCalls).toBe(1);

      // Pending airgap sync state also fails closed for remote MCP relay targets.
      setNodeAirgapEnabled(false, "test", false);
      setNodeAirgapSyncState("pending");
      const pendingRemoteRes = await fetch(remoteDesc.relay_url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${remoteDesc.relay_token}`,
          "x-linger-operation-id": "op_3",
          "x-linger-execution-lease-id": "lease_3",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/list",
        }),
      });
      expect(pendingRemoteRes.status).toBe(503);
      const pendingRemoteJson = (await pendingRemoteRes.json()) as {
        error?: { code?: string };
      };
      expect(pendingRemoteJson.error?.code).toBe("AIRGAP_BLOCKED");
    } finally {
      unmountRelay();
      await relay.close();
      await httpHost.close();
      await localMcp.close();
    }
  });

  it("blocks external global fetch on disk-activated airgap-state.json and pending/failed sync states while permitting strict loopback", async () => {
    const tmpHome = fs.mkdtempSync(
      path.join(os.tmpdir(), "linger-airgap-guard-"),
    );
    const stateFile = path.join(tmpHome, "airgap-state.json");
    let loopbackHits = 0;
    const localSrv = await startLocalServer((_req, res) => {
      loopbackHits += 1;
      res.statusCode = 200;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ ok: true }));
    });

    try {
      initNodeAirgapFromEnvOrFile({ LINGER_HOME: tmpHome });

      // Pending startup state fails closed for external hosts and allows loopback.
      setNodeAirgapSyncState("pending");
      const beforePending = getNodeAirgapSnapshot().blocked_count;
      await expect(
        fetch("http://192.0.2.1:81/pending-probe"),
      ).rejects.toSatisfy(
        (err: { cause?: { code?: string } }) =>
          err?.cause?.code === "AIRGAP_BLOCKED",
      );
      expect(getNodeAirgapSnapshot().blocked_count - beforePending).toBe(1);
      expect((await fetch(`${localSrv.url}/ping`)).status).toBe(200);

      // After synced/off in memory, desktop disk activation immediately blocks external fetch.
      setNodeAirgapEnabled(false, "test", false);
      fs.writeFileSync(
        stateFile,
        JSON.stringify({ version: 1, enabled: true, source: "desktop" }),
      );
      const beforeDisk = getNodeAirgapSnapshot().blocked_count;
      await expect(fetch("http://192.0.2.1:81/disk-probe")).rejects.toSatisfy(
        (err: { cause?: { code?: string } }) =>
          err?.cause?.code === "AIRGAP_BLOCKED",
      );
      expect(getNodeAirgapSnapshot().blocked_count - beforeDisk).toBe(1);
      expect((await fetch(`${localSrv.url}/ping`)).status).toBe(200);
      expect(loopbackHits).toBe(2);
    } finally {
      await localSrv.close();
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it("aborts in-flight remote LocalMcpRelay streams immediately and rejects connect-time lookup when Airgap turns on", async () => {
    let upstreamClosedResolve!: () => void;
    const upstreamClosed = new Promise<void>((resolve) => {
      upstreamClosedResolve = resolve;
    });
    let streamHits = 0;
    const streamSrv = await startLocalServer((req, res) => {
      streamHits += 1;
      res.statusCode = 200;
      res.setHeader("Content-Type", "text/event-stream");
      res.setHeader("Cache-Control", "no-cache");
      res.write('data: {"jsonrpc":"2.0","id":1,"result":{"chunk":1}}\n\n');
      req.on("close", () => {
        upstreamClosedResolve();
      });
    });
    const streamPort = new URL(streamSrv.url).port;

    const httpHost = await startHttpHost({ host: "127.0.0.1", port: 0 });
    let deferLookup = false;
    let lookupEnteredResolve!: () => void;
    let lookupReleaseResolve!: () => void;
    const lookupEntered = new Promise<void>((resolve) => {
      lookupEnteredResolve = resolve;
    });
    const lookupRelease = new Promise<void>((resolve) => {
      lookupReleaseResolve = resolve;
    });

    const relay = new LocalMcpRelay({
      publicOrigin: httpHost.url,
      authorizer: {
        authorizeLocalMcpRelay() {
          return;
        },
      },
      dnsLookup: async () => {
        if (deferLookup) {
          lookupEnteredResolve();
          await lookupRelease;
        }
        return [{ address: "127.0.0.1", family: 4 as const }];
      },
    });
    const unmountRelay = httpHost.mount({
      prefixes: ["/v1/local-mcp-relay"],
      fetch: (request) => {
        const relayId = new URL(request.url).pathname
          .split("/")
          .filter(Boolean)
          .pop()!;
        return relay.handle(relayId, request);
      },
    });
    httpHost.finishStartup();

    try {
      const run = {
        computerId: "comp_stream",
        tenantId: "tenant_stream",
        agentId: "agent_stream",
        runnerRevision: 1,
        workspaceGrantId: "grant_stream",
        executionRunRef: "run_stream",
        executionContextKey: "ctx_stream",
        runtimeInstanceId: "rt_stream",
        viewDigest: "digest_stream",
      };
      const expiresAt = new Date(Date.now() + 60_000).toISOString();
      const [remoteDesc] = relay.register({
        run,
        expiresAt,
        servers: [
          {
            name: "remote-stream-mcp",
            url: `http://remote-mcp.example:${streamPort}/sse`,
            toolNames: ["stream_tool"],
            allowAllTools: true,
          },
        ],
      });
      if (!remoteDesc) throw new Error("Expected remote descriptor");

      // 1. Open a live streaming response while Airgap is OFF, then flip Airgap ON.
      const streamRes = await fetch(remoteDesc.relay_url, {
        method: "GET",
        headers: {
          Authorization: `Bearer ${remoteDesc.relay_token}`,
          "x-linger-operation-id": "op_stream_1",
          "x-linger-execution-lease-id": "lease_stream_1",
        },
      });
      expect(streamRes.status).toBe(200);
      const reader = streamRes.body!.getReader();
      const firstChunk = await reader.read();
      expect(firstChunk.done).toBe(false);
      expect(new TextDecoder().decode(firstChunk.value)).toContain("chunk");

      const nextRead = reader.read();
      setNodeAirgapEnabled(true, "desktop", false);
      await expect(nextRead).rejects.toThrow();
      await upstreamClosed;

      // 2. Dial-time lookup rejection: Airgap turns ON while DNS lookup is pending.
      setNodeAirgapEnabled(false, "desktop", false);
      deferLookup = true;
      const hitsBeforeDialRace = streamHits;
      const racePromise = fetch(remoteDesc.relay_url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${remoteDesc.relay_token}`,
          "x-linger-operation-id": "op_stream_2",
          "x-linger-execution-lease-id": "lease_stream_2",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
      });
      await lookupEntered;
      setNodeAirgapEnabled(true, "desktop", false);
      lookupReleaseResolve();
      const raceRes = await racePromise;
      expect(raceRes.status).toBe(503);
      const raceJson = (await raceRes.json()) as { error?: { code?: string } };
      expect(raceJson.error?.code).toBe("AIRGAP_BLOCKED");
      expect(streamHits).toBe(hitsBeforeDialRace);

      // 3. Connect-time lookup functions directly reject queued non-loopback lookups under Airgap.
      const underlyingLookup = vi.fn(async () => [
        { address: "93.184.216.34", family: 4 as const },
      ]);
      const airgapLookup = createAirgapGuardedLookup(underlyingLookup);
      const ssrfLookup = createSsrfGuardedLookup(underlyingLookup);

      const airgapErr = await new Promise<Error | null>((resolve) => {
        airgapLookup("mcp.example.com", { all: false }, (err) => resolve(err));
      });
      expect(airgapErr).toBeInstanceOf(AirgapBlockedError);

      const ssrfErr = await new Promise<Error | null>((resolve) => {
        ssrfLookup("mcp.example.com", { all: false }, (err) => resolve(err));
      });
      expect(ssrfErr).toBeInstanceOf(AirgapBlockedError);
      expect(underlyingLookup).not.toHaveBeenCalled();

      // Strict loopback still resolves under Airgap via createAirgapGuardedLookup.
      const loopbackAddr = await new Promise<string>((resolve, reject) => {
        airgapLookup("localhost", { all: false }, (err, addr) => {
          if (err) reject(err);
          else resolve(typeof addr === "string" ? addr : "");
        });
      });
      expect(loopbackAddr).toBe("127.0.0.1");
    } finally {
      unmountRelay();
      await relay.close();
      await httpHost.close();
      await streamSrv.close();
    }
  });

  it("wraps dispatchers without .compose (Bun/tear shim) while preserving fail-closed airgap and lifecycle delegation", async () => {
    class ComposeFreeDispatcher {
      #closed = false;
      #destroyed = false;
      readonly dispatched: {
        readonly receiver: unknown;
        readonly closedAtDispatch: boolean;
        readonly options: Dispatcher.DispatchOptions;
        readonly handler: Dispatcher.DispatchHandler;
      }[] = [];
      closeCalls = 0;
      destroyReasons: unknown[] = [];
      nextReturn = true;

      get closed(): boolean {
        return this.#closed;
      }

      get destroyed(): boolean {
        return this.#destroyed;
      }

      dispatch(
        options: Dispatcher.DispatchOptions,
        handler: Dispatcher.DispatchHandler,
      ): boolean {
        this.dispatched.push({
          receiver: this,
          closedAtDispatch: this.#closed,
          options,
          handler,
        });
        return this.nextReturn;
      }

      async close(): Promise<void> {
        this.closeCalls += 1;
        this.#closed = true;
      }

      async destroy(err?: Error | null): Promise<void> {
        this.destroyReasons.push(err);
        this.#destroyed = true;
      }
    }

    const underlying = new ComposeFreeDispatcher();
    expect("compose" in underlying).toBe(false);

    const wrapped = wrapDispatcherWithAirgapGuard(underlying);
    const handler: Dispatcher.DispatchHandler = {};
    const remoteOpts: Dispatcher.DispatchOptions = {
      origin: "https://mcp.example.com",
      path: "/sse",
      method: "POST",
    };
    const loopbackOpts: Dispatcher.DispatchOptions = {
      origin: "http://127.0.0.1:4319",
      path: "/mcp",
      method: "POST",
    };

    // Airgap OFF: forwards dispatch with exact this binding and boolean return value.
    underlying.nextReturn = true;
    expect(wrapped.dispatch(remoteOpts, handler)).toBe(true);
    underlying.nextReturn = false;
    expect(wrapped.dispatch(remoteOpts, handler)).toBe(false);
    expect(underlying.dispatched).toHaveLength(2);
    expect(underlying.dispatched[0]?.receiver).toBe(underlying);
    expect(underlying.dispatched[0]?.closedAtDispatch).toBe(false);
    expect(underlying.dispatched[0]?.options).toBe(remoteOpts);
    expect(underlying.dispatched[0]?.handler).toBe(handler);

    // Airgap ON: blocks remote targets fail-closed without calling underlying dispatch.
    setNodeAirgapEnabled(true, "test", false);
    const blockedBefore = getNodeAirgapSnapshot().blocked_count;
    expect(() => wrapped.dispatch(remoteOpts, handler)).toThrow(
      AirgapBlockedError,
    );
    expect(underlying.dispatched).toHaveLength(2);
    expect(getNodeAirgapSnapshot().blocked_count).toBe(blockedBefore + 1);

    // Airgap ON: strict loopback still delegates cleanly.
    underlying.nextReturn = true;
    expect(wrapped.dispatch(loopbackOpts, handler)).toBe(true);
    expect(underlying.dispatched).toHaveLength(3);
    expect(underlying.dispatched[2]?.receiver).toBe(underlying);

    // Pending sync state also fails closed for remote targets.
    setNodeAirgapEnabled(false, "test", false);
    setNodeAirgapSyncState("pending");
    expect(() => wrapped.dispatch(remoteOpts, handler)).toThrow(
      AirgapBlockedError,
    );
    expect(underlying.dispatched).toHaveLength(3);

    // Lifecycle methods and getters forward cleanly with underlying `this`.
    expect(wrapped.closed).toBe(false);
    expect(wrapped.destroyed).toBe(false);
    await wrapped.close();
    expect(underlying.closeCalls).toBe(1);
    expect(wrapped.closed).toBe(true);
    expect(underlying.closed).toBe(true);
    const teardownError = new Error("teardown");
    await wrapped.destroy(teardownError);
    expect(underlying.destroyReasons).toEqual([teardownError]);
    expect(wrapped.destroyed).toBe(true);
    expect(underlying.destroyed).toBe(true);

    // Bare Bun-like stub lacking both .compose and .dispatch wraps cleanly and still fails closed.
    const bareStub: AirgapGuardableDispatcher = {};
    const wrappedStub = wrapDispatcherWithAirgapGuard(bareStub);
    setNodeAirgapEnabled(true, "test", false);
    expect(() => wrappedStub.dispatch?.(remoteOpts, handler)).toThrow(
      AirgapBlockedError,
    );
    setNodeAirgapEnabled(false, "test", false);
    expect(() => wrappedStub.dispatch?.(loopbackOpts, handler)).toThrow(
      TypeError,
    );

    // Real Undici Agent cannot bypass the airgap guard via Dispatcher.prototype.request or .compose.
    const realAgent = new Agent({ allowH2: true });
    const wrappedReal = wrapDispatcherWithAirgapGuard(realAgent);
    try {
      setNodeAirgapEnabled(true, "test", false);
      await expect(
        wrappedReal.request({
          origin: "https://mcp.example.com",
          path: "/sse",
          method: "GET",
        }),
      ).rejects.toThrow(AirgapBlockedError);
      const furtherComposed = wrappedReal.compose(
        (dispatch) => (opts, h) => dispatch(opts, h),
      );
      expect(() => furtherComposed.dispatch(remoteOpts, handler)).toThrow(
        AirgapBlockedError,
      );
    } finally {
      await wrappedReal.destroy();
    }
  });
});
