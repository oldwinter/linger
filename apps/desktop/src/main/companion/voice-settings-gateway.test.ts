import http from "node:http";
import type { AddressInfo } from "node:net";

import { afterEach, describe, expect, it } from "vitest";

import { silentLog, tempDirectory } from "../test-support.js";
import { CompanionGateway } from "./gateway.js";
import { PairingManager, ensureHostId } from "./pairing.js";
import { MAX_VOICE_SETTINGS_PATCH_BYTES } from "./voice-settings-guard.js";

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
  body?: Buffer | string,
  agent?: http.Agent,
): Promise<{
  status: number;
  body: string;
  headers: http.IncomingHttpHeaders;
}> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        method,
        path,
        headers,
        ...(agent ? { agent } : {}),
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () =>
          resolve({
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString("utf8"),
            headers: res.headers,
          }),
        );
      },
    );
    req.on("error", reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

describe("CompanionGateway voice-settings PATCH field allowlist & wiki-suggestions guard", () => {
  it("enforces strict PATCH key allowlist, blocks smuggling vectors before TeamHub, and allows read-only GET routes", async () => {
    const upstreamCalls: {
      method: string;
      url: string;
      body: string;
      contentEncoding: string | undefined;
    }[] = [];

    const teamhubServer = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const rawBody = Buffer.concat(chunks).toString("utf8");
        upstreamCalls.push({
          method: req.method ?? "GET",
          url: req.url ?? "",
          body: rawBody,
          contentEncoding: req.headers["content-encoding"],
        });
        res.writeHead(200, { "content-type": "application/json" });
        if ((req.url ?? "").endsWith("/wiki-suggestions")) {
          res.end(
            JSON.stringify({
              suggestions: [
                {
                  term: "LingerX",
                  source_kind: "project",
                  page_id: "page_1",
                  page_title: "LingerX Mobile",
                  already_in_vocabulary: false,
                },
              ],
            }),
          );
          return;
        }
        res.end(
          JSON.stringify({
            speech_provider: "auto",
            language: "auto",
            custom_vocabulary: ["Linger"],
            spoken_languages: ["en", "zh"],
            summary_output_language: "auto_dominant",
          }),
        );
      });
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
      getTenantId: () => "ten_1",
      mintDeviceSession: async () => ({
        sessionCookie: "voice_vocab_cookie",
        sessionMode: "dedicated",
        tenantId: "ten_1",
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
        device_name: "iPhone Test",
        platform: "ios",
        app_version: "0.9.0",
      }),
    );
    expect(pairRes.status).toBe(200);
    const { token } = JSON.parse(pairRes.body) as { token: string };
    const authHeaders = {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    };

    // 1. Valid GET routes pass through with zero credential fields.
    const getRes = await httpReq(
      listenPort,
      "GET",
      "/v0/tenants/ten_1/voice-settings",
      { authorization: `Bearer ${token}` },
    );
    expect(getRes.status).toBe(200);
    for (const secretKey of ["api_key", "secret", "token", "password"]) {
      expect(getRes.body.toLowerCase()).not.toContain(secretKey);
    }

    const wikiRes = await httpReq(
      listenPort,
      "GET",
      "/v0/tenants/ten_1/voice-settings/vocabulary/wiki-suggestions",
      { authorization: `Bearer ${token}` },
    );
    expect(wikiRes.status).toBe(200);
    expect(JSON.parse(wikiRes.body).suggestions).toHaveLength(1);

    // 2. Valid isolated PATCH requests are canonically re-serialized before reaching TeamHub.
    const validCases = [
      {
        body: ' { "custom_vocabulary" : [ "Linger" , "Soniox" , "\\u4f60\\u597d" ] } ',
        want: '{"custom_vocabulary":["Linger","Soniox","\u4f60\u597d"]}',
      },
      {
        body: '{"custom_vocabulary":[]}',
        want: '{"custom_vocabulary":[]}',
      },
      {
        body: '{"spoken_languages":["en","zh"]}',
        want: '{"spoken_languages":["en","zh"]}',
      },
      {
        body: '{"summary_output_language":"auto_dominant"}',
        want: '{"summary_output_language":"auto_dominant"}',
      },
      {
        body: '{"summary_output_language":"zh-CN"}',
        want: '{"summary_output_language":"zh-CN"}',
      },
    ];
    for (const tc of validCases) {
      upstreamCalls.length = 0;
      const res = await httpReq(
        listenPort,
        "PATCH",
        "/v0/tenants/ten_1/voice-settings",
        authHeaders,
        tc.body,
      );
      expect(res.status, tc.body).toBe(200);
      expect(upstreamCalls).toHaveLength(1);
      expect(upstreamCalls[0]!.body).toBe(tc.want);
      expect(upstreamCalls[0]!.contentEncoding).toBeUndefined();
    }

    // 3. Disallowed HTTP methods fail before hitting TeamHub.
    for (const [method, path] of [
      ["PUT", "/v0/tenants/ten_1/voice-settings"],
      ["POST", "/v0/tenants/ten_1/voice-settings"],
      ["DELETE", "/v0/tenants/ten_1/voice-settings"],
      ["POST", "/v0/tenants/ten_1/voice-settings/vocabulary/wiki-suggestions"],
      ["PATCH", "/v0/tenants/ten_1/voice-settings/vocabulary/wiki-suggestions"],
      [
        "DELETE",
        "/v0/tenants/ten_1/voice-settings/vocabulary/wiki-suggestions",
      ],
    ] as const) {
      upstreamCalls.length = 0;
      const blocked = await httpReq(
        listenPort,
        method,
        path,
        authHeaders,
        '{"custom_vocabulary":[]}',
      );
      expect(blocked.status, `${method} ${path}`).toBe(403);
      expect(upstreamCalls).toHaveLength(0);
    }

    // 4. Adversarial PATCH bodies fail with 403/400 and NEVER reach TeamHub.
    const attackCases: {
      name: string;
      headers?: Record<string, string>;
      body: Buffer | string;
      wantStatus: 400 | 403;
    }[] = [
      {
        name: "speech_provider injection",
        body: '{"speech_provider":"cloud"}',
        wantStatus: 403,
      },
      {
        name: "mixed allowed + speech_provider",
        body: '{"custom_vocabulary":["Linger"],"speech_provider":"local"}',
        wantStatus: 403,
      },
      {
        name: "api_key injection",
        body: '{"api_key":"sk-live-secret"}',
        wantStatus: 403,
      },
      {
        name: "endpoint injection",
        body: '{"endpoint":"https://evil.example"}',
        wantStatus: 403,
      },
      {
        name: "local_model_id injection",
        body: '{"local_model_id":"whisper-large"}',
        wantStatus: 403,
      },
      {
        name: "tts_engine injection",
        body: '{"tts_engine":"cloud"}',
        wantStatus: 403,
      },
      {
        name: "tts_voice injection",
        body: '{"tts_voice":"af_heart"}',
        wantStatus: 403,
      },
      {
        name: "legacy language injection",
        body: '{"language":"en"}',
        wantStatus: 403,
      },
      {
        name: "unknown key",
        body: '{"unknown_key":true}',
        wantStatus: 403,
      },
      {
        name: "mixed-case key",
        body: '{"Custom_Vocabulary":["Linger"]}',
        wantStatus: 403,
      },
      {
        name: "escaped allowed key smuggling",
        body: '{"custom\\u005fvocabulary":["Linger"]}',
        wantStatus: 403,
      },
      {
        name: "escaped speech_provider smuggling",
        body: '{"\\u0073peech_provider":"local"}',
        wantStatus: 403,
      },
      {
        name: "duplicate custom_vocabulary",
        body: '{"custom_vocabulary":["a"],"custom_vocabulary":["b"]}',
        wantStatus: 400,
      },
      {
        name: "duplicate summary_output_language",
        body: '{"summary_output_language":"en","summary_output_language":"zh-CN"}',
        wantStatus: 400,
      },
      { name: "empty body", body: "", wantStatus: 400 },
      { name: "empty object", body: "{}", wantStatus: 400 },
      { name: "array body", body: '["Linger"]', wantStatus: 400 },
      { name: "null body", body: "null", wantStatus: 400 },
      {
        name: "trailing second JSON object",
        body: '{"custom_vocabulary":[]}{"speech_provider":"local"}',
        wantStatus: 400,
      },
      {
        name: "trailing garbage",
        body: '{"custom_vocabulary":[]} garbage',
        wantStatus: 400,
      },
      {
        name: "trailing comma",
        body: '{"custom_vocabulary":[],}',
        wantStatus: 400,
      },
      {
        name: "utf8 BOM prefix",
        body: Buffer.concat([
          Buffer.from([0xef, 0xbb, 0xbf]),
          Buffer.from('{"custom_vocabulary":[]}', "utf8"),
        ]),
        wantStatus: 400,
      },
      {
        name: "raw NUL byte",
        body: Buffer.from('{"custom_vocabulary":["a\u0000b"]}', "utf8"),
        wantStatus: 400,
      },
      {
        name: "escaped NUL",
        body: '{"custom_vocabulary":["a\\u0000b"]}',
        wantStatus: 400,
      },
      {
        name: "invalid UTF-8 bytes",
        body: Buffer.from([0x7b, 0xff, 0x7d]),
        wantStatus: 400,
      },
      {
        name: "custom_vocabulary null rejected",
        body: '{"custom_vocabulary":null}',
        wantStatus: 400,
      },
      {
        name: "custom_vocabulary number elem rejected",
        body: '{"custom_vocabulary":[123]}',
        wantStatus: 400,
      },
      {
        name: "spoken_languages object rejected",
        body: '{"spoken_languages":{}}',
        wantStatus: 400,
      },
      {
        name: "summary_output_language null rejected",
        body: '{"summary_output_language":null}',
        wantStatus: 400,
      },
      {
        name: "summary_output_language auto rejected",
        body: '{"summary_output_language":"auto"}',
        wantStatus: 400,
      },
      {
        name: "gzip content-encoding smuggling",
        headers: { "content-encoding": "gzip" },
        body: '{"custom_vocabulary":[]}',
        wantStatus: 400,
      },
      {
        name: "multi-value content-encoding smuggling",
        headers: { "content-encoding": "identity, gzip" },
        body: '{"custom_vocabulary":[]}',
        wantStatus: 400,
      },
      {
        name: "oversized body",
        body: `{"custom_vocabulary":["${"a".repeat(MAX_VOICE_SETTINGS_PATCH_BYTES + 64)}"]}`,
        wantStatus: 400,
      },
    ];

    for (const tc of attackCases) {
      upstreamCalls.length = 0;
      const res = await httpReq(
        listenPort,
        "PATCH",
        "/v0/tenants/ten_1/voice-settings",
        { ...authHeaders, ...(tc.headers ?? {}) },
        tc.body,
      );
      expect(res.status, `${tc.name}: ${res.body}`).toBe(tc.wantStatus);
      expect(upstreamCalls, `${tc.name} must not reach TeamHub`).toHaveLength(
        0,
      );
    }

    // 5. Keep-alive framing safety: body-bearing rejected routes and guards
    //    must close cleanly without desyncing subsequent requests on the same
    //    keep-alive agent (5 consecutive cycles, zero ECONNRESET / socket hang up).
    const keepAliveAgent = new http.Agent({ keepAlive: true, maxSockets: 1 });
    cleanups.push(async () => {
      keepAliveAgent.destroy();
    });
    const oversizedBody = `{"custom_vocabulary":["${"a".repeat(MAX_VOICE_SETTINGS_PATCH_BYTES + 64)}"]}`;

    for (let cycle = 0; cycle < 5; cycle += 1) {
      upstreamCalls.length = 0;
      const putRejected = await httpReq(
        listenPort,
        "PUT",
        "/v0/tenants/ten_1/voice-settings",
        authHeaders,
        '{"custom_vocabulary":[]}',
        keepAliveAgent,
      );
      expect(putRejected.status, `cycle ${cycle} PUT`).toBe(403);
      expect(putRejected.headers.connection, `cycle ${cycle} PUT conn`).toBe(
        "close",
      );
      expect(upstreamCalls).toHaveLength(0);

      const patchAfterPut = await httpReq(
        listenPort,
        "PATCH",
        "/v0/tenants/ten_1/voice-settings",
        authHeaders,
        '{"custom_vocabulary":["LingerX"]}',
        keepAliveAgent,
      );
      expect(patchAfterPut.status, `cycle ${cycle} PATCH after PUT`).toBe(200);
      expect(upstreamCalls).toHaveLength(1);
      expect(upstreamCalls[0]!.body).toBe('{"custom_vocabulary":["LingerX"]}');

      upstreamCalls.length = 0;
      const postWikiRejected = await httpReq(
        listenPort,
        "POST",
        "/v0/tenants/ten_1/voice-settings/vocabulary/wiki-suggestions",
        authHeaders,
        '{"custom_vocabulary":[]}',
        keepAliveAgent,
      );
      expect(postWikiRejected.status, `cycle ${cycle} POST wiki`).toBe(403);
      expect(
        postWikiRejected.headers.connection,
        `cycle ${cycle} POST wiki conn`,
      ).toBe("close");

      const unauthPatchRejected = await httpReq(
        listenPort,
        "PATCH",
        "/v0/tenants/ten_1/voice-settings",
        {
          authorization: "Bearer invalid-token",
          "content-type": "application/json",
        },
        '{"custom_vocabulary":["Blocked"]}',
        keepAliveAgent,
      );
      expect(unauthPatchRejected.status, `cycle ${cycle} 401 PATCH`).toBe(401);
      expect(
        unauthPatchRejected.headers.connection,
        `cycle ${cycle} 401 PATCH conn`,
      ).toBe("close");

      const forbiddenKeyRejected = await httpReq(
        listenPort,
        "PATCH",
        "/v0/tenants/ten_1/voice-settings",
        authHeaders,
        '{"speech_provider":"cloud"}',
        keepAliveAgent,
      );
      expect(
        forbiddenKeyRejected.status,
        `cycle ${cycle} forbidden key PATCH`,
      ).toBe(403);

      const gzipRejected = await httpReq(
        listenPort,
        "PATCH",
        "/v0/tenants/ten_1/voice-settings",
        { ...authHeaders, "content-encoding": "gzip" },
        '{"custom_vocabulary":[]}',
        keepAliveAgent,
      );
      expect(gzipRejected.status, `cycle ${cycle} gzip PATCH`).toBe(400);

      const oversizedRejected = await httpReq(
        listenPort,
        "PATCH",
        "/v0/tenants/ten_1/voice-settings",
        authHeaders,
        oversizedBody,
        keepAliveAgent,
      );
      expect(oversizedRejected.status, `cycle ${cycle} oversized PATCH`).toBe(
        400,
      );
      expect(
        oversizedRejected.headers.connection,
        `cycle ${cycle} oversized PATCH conn`,
      ).toBe("close");
      expect(upstreamCalls).toHaveLength(0);

      const patchAfterRejects = await httpReq(
        listenPort,
        "PATCH",
        "/v0/tenants/ten_1/voice-settings",
        authHeaders,
        '{"custom_vocabulary":["LingerX"]}',
        keepAliveAgent,
      );
      expect(
        patchAfterRejects.status,
        `cycle ${cycle} valid PATCH after rejects`,
      ).toBe(200);
      expect(upstreamCalls).toHaveLength(1);
      expect(upstreamCalls[0]!.body).toBe('{"custom_vocabulary":["LingerX"]}');
    }
  });
});
