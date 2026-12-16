import http from "node:http";
import type { AddressInfo } from "node:net";

import { afterEach, describe, expect, it } from "vitest";

import { silentLog, tempDirectory } from "../test-support.js";
import { ALLOWED_V0_ROUTE_SPECS } from "./allowed-routes.js";
import {
  CompanionGateway,
  isAllowedV0Route,
  normalizeRequestPath,
} from "./gateway.js";
import { PairingManager, ensureHostId } from "./pairing.js";

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

async function httpReq(
  port: number,
  method: string,
  path: string,
  headers: Record<string, string> = {},
  body?: string,
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        method,
        path,
        headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () =>
          resolve({
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString("utf8"),
          }),
        );
      },
    );
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}

describe("CompanionGateway routine run cancel allowlist", () => {
  it("allows POST /v0/routines/:routineId/runs/:runId/cancel and blocks mismatched methods or traversal", async () => {
    expect(
      ALLOWED_V0_ROUTE_SPECS.some(
        ([method, pattern]) =>
          method === "POST" && pattern === "/v0/routines/:/runs/:/cancel",
      ),
    ).toBe(true);
    expect(
      isAllowedV0Route("POST", "/v0/routines/rt_1/runs/run_1/cancel"),
    ).toBe(true);
    expect(isAllowedV0Route("GET", "/v0/routines/rt_1/runs/run_1/cancel")).toBe(
      false,
    );
    expect(
      isAllowedV0Route("DELETE", "/v0/routines/rt_1/runs/run_1/cancel"),
    ).toBe(false);
    expect(
      isAllowedV0Route("POST", "/v0/routines/rt_1/runs/run_1/cancel/extra"),
    ).toBe(false);
    expect(isAllowedV0Route("POST", "/v0/routines/../runs/run_1/cancel")).toBe(
      false,
    );
    expect(
      isAllowedV0Route("POST", "/v0/routines/rt_1/runs/run_1%2fadmin/cancel"),
    ).toBe(false);

    const upstreamHits: string[] = [];
    const teamhubServer = http.createServer((req, res) => {
      upstreamHits.push(`${req.method ?? "GET"} ${req.url ?? ""}`);
      res.writeHead(202, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: "run_1",
          routine_id: "rt_1",
          status: "running",
          cancellation_requested_at: "2026-12-16T00:00:00Z",
        }),
      );
    });
    const teamhubPort = await new Promise<number>((resolve) => {
      teamhubServer.listen(0, "127.0.0.1", () => {
        resolve((teamhubServer.address() as AddressInfo).port);
      });
    });
    cleanups.push(
      () =>
        new Promise<void>((resolve) => teamhubServer.close(() => resolve())),
    );

    const dir = tempDirectory();
    const hostId = ensureHostId(dir);
    const pairing = new PairingManager({
      directory: dir,
      hostId,
      getHostName: () => "Companion Mac",
      getTlsFingerprint: () => "",
      getTenantId: () => "tenant_rt",
      mintDeviceSession: async () => ({
        sessionCookie: "rt_session_cookie",
        sessionMode: "dedicated",
        tenantId: "tenant_rt",
      }),
      onDeviceRevoked: () => {},
      log: silentLog,
    });
    const gateway = new CompanionGateway({
      hostId,
      getHostName: () => "Companion Mac",
      desktopVersion: "0.9.0",
      tls: false,
      port: 0,
      bindHost: "127.0.0.1",
      pairing,
      getTeamHubBaseUrl: () => `http://127.0.0.1:${teamhubPort}`,
      getDocumentRuntimeUrl: () => undefined,
      getStatusSnapshot: () => ({
        computer_id: null,
        daemon_connection: "online",
        runtime_state: "ready",
        active_operations: 0,
        prevent_sleep: false,
        local_server_phase: "ready",
        local_models_degraded: false,
        server_url_mode: "local",
      }),
      log: silentLog,
    });
    const listenPort = await gateway.start();
    cleanups.push(() => gateway.stop());

    const win = pairing.openPairingWindow();
    const pairRes = await httpReq(
      listenPort,
      "POST",
      "/companion/v1/pair",
      { "content-type": "application/json" },
      JSON.stringify({
        code: win.pair_secret,
        device_name: "Pixel Test",
        platform: "android",
        app_version: "0.9.0",
      }),
    );
    expect(pairRes.status).toBe(200);
    const paired = JSON.parse(pairRes.body) as { token: string };

    for (const [method, blockedPath] of [
      ["GET", "/v0/routines/rt_1/runs/run_1/cancel"],
      ["DELETE", "/v0/routines/rt_1/runs/run_1/cancel"],
      ["POST", "/v0/routines/rt_1/runs/run_1/cancel/extra"],
    ] as const) {
      const blocked = await httpReq(listenPort, method, blockedPath, {
        authorization: `Bearer ${paired.token}`,
      });
      expect(blocked.status, `${method} ${blockedPath}`).toBe(403);
    }
    for (const path of [
      "/v0/routines/rt_1/runs/run_1/cancel/",
      "/v0/routines//rt_1/runs/run_1/cancel",
      "//v0/routines/rt_1/runs/run_1/cancel",
      "///v0/routines///rt_1///runs///run_1///cancel///",
      "/v0/routines/%20/runs/run_1/cancel",
      "/v0/routines/rt_1/runs/1/cancel?x=%00",
    ]) {
      expect(normalizeRequestPath(path).ok, path).toBe(false);
      expect(isAllowedV0Route("POST", path), path).toBe(false);
      const blocked = await httpReq(listenPort, "POST", path, {
        authorization: `Bearer ${paired.token}`,
      });
      expect(blocked.status, path).toBe(404);
    }
    expect(isAllowedV0Route("POST", "/v0/routines/ /runs/run_1/cancel")).toBe(
      false,
    );
    expect(normalizeRequestPath("/").ok).toBe(true);
    expect(upstreamHits).toEqual([]);

    const valid = "/v0/routines/rt_1/runs/run_1/cancel?x=a%20b";
    const allowed = await httpReq(listenPort, "POST", valid, {
      authorization: `Bearer ${paired.token}`,
    });
    expect(allowed.status).toBe(202);
    expect(JSON.parse(allowed.body)).toMatchObject({
      id: "run_1",
      routine_id: "rt_1",
    });
    expect(upstreamHits).toEqual([`POST ${valid}`]);
  });
});
