import http from "node:http";
import type { AddressInfo } from "node:net";

import { afterEach, describe, expect, it } from "vitest";

import { silentLog, tempDirectory } from "../test-support.js";
import { CompanionGateway } from "./gateway.js";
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

describe("CompanionGateway document routes and LiveKit proxy", () => {
  it("allows Markdown version save and draft-title rename and rewrites loopback LiveKit credentials", async () => {
    const livekitServer = http.createServer((req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ validated: true, path: req.url }));
    });
    const livekitPort = await new Promise<number>((resolve) => {
      livekitServer.listen(0, "127.0.0.1", () => {
        resolve((livekitServer.address() as AddressInfo).port);
      });
    });
    cleanups.push(
      () =>
        new Promise<void>((resolve) => livekitServer.close(() => resolve())),
    );

    const teamhubServer = http.createServer((req, res) => {
      if (req.url === "/v0/voice-sessions/vs_1/connection-credentials") {
        res.writeHead(201, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            endpoint: `ws://127.0.0.1:${livekitPort}`,
            credential: "jwt-token-placeholder-value",
            generation: 1,
          }),
        );
        return;
      }
      res.writeHead(201, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, method: req.method, path: req.url }));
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
      getHostName: () => "LiveKit Studio Mac",
      getTlsFingerprint: () => "",
      getTenantId: () => "tenant_lk",
      mintDeviceSession: async () => ({
        sessionCookie: "lk_session_cookie",
        sessionMode: "dedicated",
        tenantId: "tenant_lk",
      }),
      onDeviceRevoked: () => {},
      log: silentLog,
    });
    const gateway = new CompanionGateway({
      hostId,
      getHostName: () => "LiveKit Studio Mac",
      desktopVersion: "0.16.20",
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
        app_version: "0.1.0",
      }),
    );
    expect(pairRes.status).toBe(200);
    const paired = JSON.parse(pairRes.body) as { token: string };

    const saveDocRes = await httpReq(
      listenPort,
      "POST",
      "/v0/documents/doc_1/versions",
      {
        authorization: `Bearer ${paired.token}`,
        "content-type": "application/json",
      },
      "{}",
    );
    expect(saveDocRes.status).toBe(201);

    const draftTitleRes = await httpReq(
      listenPort,
      "PATCH",
      "/v0/documents/doc_1/draft-title",
      {
        authorization: `Bearer ${paired.token}`,
        "content-type": "application/json",
      },
      JSON.stringify({ title: "Updated" }),
    );
    expect(draftTitleRes.status).toBe(201);

    const credRes = await httpReq(
      listenPort,
      "POST",
      "/v0/voice-sessions/vs_1/connection-credentials",
      { authorization: `Bearer ${paired.token}` },
    );
    expect(credRes.status).toBe(201);
    const creds = JSON.parse(credRes.body) as { endpoint: string };
    expect(creds.endpoint).toBe(
      `ws://127.0.0.1:${listenPort}/companion/v1/livekit-rtc`,
    );

    const validateRes = await httpReq(
      listenPort,
      "GET",
      "/companion/v1/livekit-rtc/rtc/validate?access_token=jwt-token-placeholder-value",
    );
    expect(validateRes.status).toBe(200);
    expect(JSON.parse(validateRes.body)).toMatchObject({
      validated: true,
      path: "/rtc/validate?access_token=jwt-token-placeholder-value",
    });

    // #1408: Unissued arbitrary 16+ char access_token must be rejected with 401.
    const forgedTokenRes = await httpReq(
      listenPort,
      "GET",
      "/companion/v1/livekit-rtc/rtc/validate?access_token=0123456789abcdef",
    );
    expect(forgedTokenRes.status).toBe(401);

    // #1408: Non-GET HTTP methods (POST /twirp, DELETE /internal/metrics) are blocked even with valid auth.
    const postTwirpRes = await httpReq(
      listenPort,
      "POST",
      "/companion/v1/livekit-rtc/twirp/livekit.RoomService/ListRooms?access_token=jwt-token-placeholder-value",
      { "content-type": "application/json" },
      "{}",
    );
    expect(postTwirpRes.status).toBe(405);

    const deleteMetricsRes = await httpReq(
      listenPort,
      "DELETE",
      "/companion/v1/livekit-rtc/internal/metrics?access_token=jwt-token-placeholder-value",
    );
    expect(deleteMetricsRes.status).toBe(405);

    // #1408: Non-allowlisted GET paths are blocked with 403.
    for (const forbiddenPath of [
      "/companion/v1/livekit-rtc/internal/metrics?access_token=jwt-token-placeholder-value",
      "/companion/v1/livekit-rtc/twirp/livekit.RoomService/ListRooms?access_token=jwt-token-placeholder-value",
      "/companion/v1/livekit-rtc/rtc/extra?access_token=jwt-token-placeholder-value",
      "/companion/v1/livekit-rtc?access_token=jwt-token-placeholder-value",
    ]) {
      const res = await httpReq(listenPort, "GET", forbiddenPath);
      expect(res.status, forbiddenPath).toBe(403);
    }

    // A trailing separator is rejected before the LiveKit route check.
    const trailingSlash = await httpReq(
      listenPort,
      "GET",
      "/companion/v1/livekit-rtc/?access_token=jwt-token-placeholder-value",
    );
    expect(trailingSlash.status).toBe(404);

    // #1408: Encoded traversal is rejected before upstream forwarding.
    const traversalRes = await httpReq(
      listenPort,
      "GET",
      "/companion/v1/livekit-rtc/rtc/%2e%2e/metrics?access_token=jwt-token-placeholder-value",
    );
    expect([400, 403]).toContain(traversalRes.status);

    // #1408: Revoking the paired device immediately invalidates previously issued LiveKit credentials.
    const devices = pairing.listDevices();
    expect(devices).toHaveLength(1);
    pairing.revokeDevice(devices[0]!.device_id);
    gateway.revokeDeviceConnections(devices[0]!.device_id);

    const revokedRes = await httpReq(
      listenPort,
      "GET",
      "/companion/v1/livekit-rtc/rtc/validate?access_token=jwt-token-placeholder-value",
    );
    expect(revokedRes.status).toBe(401);
  });
});
