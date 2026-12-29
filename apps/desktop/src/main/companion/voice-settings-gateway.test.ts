import http from "node:http";
import type { AddressInfo } from "node:net";

import { afterEach, describe, expect, it } from "vitest";

import { silentLog, tempDirectory } from "../test-support.js";
import { CompanionGateway } from "./gateway.js";
import { PairingManager, ensureHostId } from "./pairing.js";
import { MAX_REJECTED_BODY_DRAIN_BYTES } from "./rejected-body-drain.js";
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

async function httpReqDelayedChunk(
  port: number,
  method: string,
  path: string,
  headers: Record<string, string>,
  body: string,
  agent: http.Agent,
  delayMs = 10,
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
        agent,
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
    req.flushHeaders();
    const timer = setTimeout(() => {
      if (!req.destroyed) {
        req.write(body);
        req.end();
      }
    }, delayMs);
    req.once("close", () => clearTimeout(timer));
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

    // 3. Disallowed HTTP methods fail before hitting TeamHub under BOTH the
    //    default http.globalAgent and an explicit keepAlive: true agent
    //    (matching Node 26's default http.globalAgent.keepAlive === true, where
    //    unframed DELETE with a body previously poisoned keep-alive sockets).
    const disallowedMethodAgent = new http.Agent({
      keepAlive: true,
      maxSockets: 1,
    });
    cleanups.push(async () => {
      disallowedMethodAgent.destroy();
    });
    for (const agent of [undefined, disallowedMethodAgent]) {
      for (const [method, path] of [
        ["PUT", "/v0/tenants/ten_1/voice-settings"],
        ["POST", "/v0/tenants/ten_1/voice-settings"],
        ["DELETE", "/v0/tenants/ten_1/voice-settings"],
        [
          "POST",
          "/v0/tenants/ten_1/voice-settings/vocabulary/wiki-suggestions",
        ],
        [
          "PATCH",
          "/v0/tenants/ten_1/voice-settings/vocabulary/wiki-suggestions",
        ],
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
          agent,
        );
        expect(blocked.status, `${method} ${path}`).toBe(403);
        expect(blocked.headers.connection, `${method} ${path} conn`).toBe(
          "close",
        );
        expect(upstreamCalls).toHaveLength(0);
      }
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

    // 5. Keep-alive framing safety across BOTH chunked Transfer-Encoding (no
    //    Content-Length + split headers/delayed chunk writes reproducing macOS
    //    BSD TCP timing) AND explicit Content-Length on a shared keepAliveAgent
    //    (5 consecutive cycles, zero ECONNRESET / socket hang up).
    const keepAliveAgent = new http.Agent({ keepAlive: true, maxSockets: 1 });
    cleanups.push(async () => {
      keepAliveAgent.destroy();
    });
    const smallBody = '{"custom_vocabulary":[]}';
    const smallBodyLen = String(Buffer.byteLength(smallBody, "utf8"));
    const oversizedRejectedBody = `{"custom_vocabulary":["${"b".repeat(MAX_REJECTED_BODY_DRAIN_BYTES + 8192)}"]}`;
    const oversizedPatchBody = `{"custom_vocabulary":["${"a".repeat(MAX_VOICE_SETTINGS_PATCH_BYTES + 64)}"]}`;

    for (let cycle = 0; cycle < 5; cycle += 1) {
      // 5a. PUT /voice-settings — chunked (no Content-Length) + delayed chunk + explicit Content-Length -> valid PATCH
      upstreamCalls.length = 0;
      const putChunked = await httpReq(
        listenPort,
        "PUT",
        "/v0/tenants/ten_1/voice-settings",
        authHeaders,
        smallBody,
        keepAliveAgent,
      );
      expect(putChunked.status, `cycle ${cycle} PUT chunked`).toBe(403);
      expect(
        putChunked.headers.connection,
        `cycle ${cycle} PUT chunked conn`,
      ).toBe("close");

      const putDelayed = await httpReqDelayedChunk(
        listenPort,
        "PUT",
        "/v0/tenants/ten_1/voice-settings",
        authHeaders,
        smallBody,
        keepAliveAgent,
      );
      expect(putDelayed.status, `cycle ${cycle} PUT delayed chunk`).toBe(403);
      expect(
        putDelayed.headers.connection,
        `cycle ${cycle} PUT delayed conn`,
      ).toBe("close");

      const putExplicitLen = await httpReq(
        listenPort,
        "PUT",
        "/v0/tenants/ten_1/voice-settings",
        { ...authHeaders, "content-length": smallBodyLen },
        smallBody,
        keepAliveAgent,
      );
      expect(putExplicitLen.status, `cycle ${cycle} PUT Content-Length`).toBe(
        403,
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

      // 5b. POST .../wiki-suggestions — chunked + delayed chunk + explicit Content-Length -> valid PATCH
      upstreamCalls.length = 0;
      const postWikiChunked = await httpReq(
        listenPort,
        "POST",
        "/v0/tenants/ten_1/voice-settings/vocabulary/wiki-suggestions",
        authHeaders,
        smallBody,
        keepAliveAgent,
      );
      expect(postWikiChunked.status, `cycle ${cycle} POST wiki chunked`).toBe(
        403,
      );

      const postWikiDelayed = await httpReqDelayedChunk(
        listenPort,
        "POST",
        "/v0/tenants/ten_1/voice-settings/vocabulary/wiki-suggestions",
        authHeaders,
        smallBody,
        keepAliveAgent,
      );
      expect(
        postWikiDelayed.status,
        `cycle ${cycle} POST wiki delayed chunk`,
      ).toBe(403);

      const postWikiExplicitLen = await httpReq(
        listenPort,
        "POST",
        "/v0/tenants/ten_1/voice-settings/vocabulary/wiki-suggestions",
        { ...authHeaders, "content-length": smallBodyLen },
        smallBody,
        keepAliveAgent,
      );
      expect(
        postWikiExplicitLen.status,
        `cycle ${cycle} POST wiki Content-Length`,
      ).toBe(403);
      expect(upstreamCalls).toHaveLength(0);

      const patchAfterPostWiki = await httpReq(
        listenPort,
        "PATCH",
        "/v0/tenants/ten_1/voice-settings",
        authHeaders,
        '{"custom_vocabulary":["LingerX"]}',
        keepAliveAgent,
      );
      expect(
        patchAfterPostWiki.status,
        `cycle ${cycle} PATCH after POST wiki`,
      ).toBe(200);
      expect(upstreamCalls).toHaveLength(1);
      expect(upstreamCalls[0]!.body).toBe('{"custom_vocabulary":["LingerX"]}');

      // 5b-ii. Node 26 keep-alive unframed DELETE repro: DELETE with body and
      //        NO Content-Length / Transfer-Encoding header must return
      //        connection: close so keepAliveAgent never reuses a poisoned
      //        socket for the immediately following valid PATCH or GET.
      upstreamCalls.length = 0;
      const deleteVoiceUnframed = await httpReq(
        listenPort,
        "DELETE",
        "/v0/tenants/ten_1/voice-settings",
        authHeaders,
        smallBody,
        keepAliveAgent,
      );
      expect(
        deleteVoiceUnframed.status,
        `cycle ${cycle} unframed DELETE voice-settings`,
      ).toBe(403);
      expect(
        deleteVoiceUnframed.headers.connection,
        `cycle ${cycle} unframed DELETE voice-settings conn`,
      ).toBe("close");
      expect(upstreamCalls).toHaveLength(0);

      const patchAfterDeleteVoice = await httpReq(
        listenPort,
        "PATCH",
        "/v0/tenants/ten_1/voice-settings",
        authHeaders,
        '{"custom_vocabulary":["LingerX"]}',
        keepAliveAgent,
      );
      expect(
        patchAfterDeleteVoice.status,
        `cycle ${cycle} PATCH after unframed DELETE voice-settings`,
      ).toBe(200);
      expect(upstreamCalls).toHaveLength(1);
      expect(upstreamCalls[0]!.body).toBe('{"custom_vocabulary":["LingerX"]}');

      upstreamCalls.length = 0;
      const deleteWikiUnframed = await httpReq(
        listenPort,
        "DELETE",
        "/v0/tenants/ten_1/voice-settings/vocabulary/wiki-suggestions",
        authHeaders,
        smallBody,
        keepAliveAgent,
      );
      expect(
        deleteWikiUnframed.status,
        `cycle ${cycle} unframed DELETE wiki-suggestions`,
      ).toBe(403);
      expect(
        deleteWikiUnframed.headers.connection,
        `cycle ${cycle} unframed DELETE wiki-suggestions conn`,
      ).toBe("close");
      expect(upstreamCalls).toHaveLength(0);

      const getWikiAfterDelete = await httpReq(
        listenPort,
        "GET",
        "/v0/tenants/ten_1/voice-settings/vocabulary/wiki-suggestions",
        { authorization: `Bearer ${token}` },
        undefined,
        keepAliveAgent,
      );
      expect(
        getWikiAfterDelete.status,
        `cycle ${cycle} GET wiki after unframed DELETE wiki`,
      ).toBe(200);
      expect(upstreamCalls).toHaveLength(1);

      upstreamCalls.length = 0;
      const patchAfterDeleteWiki = await httpReq(
        listenPort,
        "PATCH",
        "/v0/tenants/ten_1/voice-settings",
        authHeaders,
        '{"custom_vocabulary":["LingerX"]}',
        keepAliveAgent,
      );
      expect(
        patchAfterDeleteWiki.status,
        `cycle ${cycle} PATCH after unframed DELETE wiki`,
      ).toBe(200);
      expect(upstreamCalls).toHaveLength(1);
      expect(upstreamCalls[0]!.body).toBe('{"custom_vocabulary":["LingerX"]}');

      // 5c. Guard-rejected PATCHes (unauthorized delayed chunk, forbidden key, gzip delayed chunk)
      upstreamCalls.length = 0;
      const unauthPatchRejected = await httpReqDelayedChunk(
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
      expect(
        unauthPatchRejected.status,
        `cycle ${cycle} 401 delayed PATCH`,
      ).toBe(401);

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

      const gzipRejected = await httpReqDelayedChunk(
        listenPort,
        "PATCH",
        "/v0/tenants/ten_1/voice-settings",
        { ...authHeaders, "content-encoding": "gzip" },
        smallBody,
        keepAliveAgent,
      );
      expect(gzipRejected.status, `cycle ${cycle} gzip delayed PATCH`).toBe(
        400,
      );
      expect(upstreamCalls).toHaveLength(0);

      const patchAfterGuards = await httpReq(
        listenPort,
        "PATCH",
        "/v0/tenants/ten_1/voice-settings",
        authHeaders,
        '{"custom_vocabulary":["LingerX"]}',
        keepAliveAgent,
      );
      expect(
        patchAfterGuards.status,
        `cycle ${cycle} PATCH after guard rejects`,
      ).toBe(200);
      expect(upstreamCalls).toHaveLength(1);

      // 5d. Oversized (> 64 KiB) rejected route body (both chunked and explicit
      //     Content-Length) and oversized (> 256 KiB) PATCH stop draining and
      //     close cleanly with connection: close; subsequent valid PATCH on the
      //     same keepAliveAgent opens a fresh socket and returns 200.
      upstreamCalls.length = 0;
      const oversizedPutChunked = await httpReq(
        listenPort,
        "PUT",
        "/v0/tenants/ten_1/voice-settings",
        authHeaders,
        oversizedRejectedBody,
        keepAliveAgent,
      );
      expect(
        oversizedPutChunked.status,
        `cycle ${cycle} oversized PUT chunked`,
      ).toBe(403);
      expect(
        oversizedPutChunked.headers.connection,
        `cycle ${cycle} oversized PUT chunked conn`,
      ).toBe("close");

      const oversizedPutExplicitLen = await httpReq(
        listenPort,
        "PUT",
        "/v0/tenants/ten_1/voice-settings",
        {
          ...authHeaders,
          "content-length": String(
            Buffer.byteLength(oversizedRejectedBody, "utf8"),
          ),
        },
        oversizedRejectedBody,
        keepAliveAgent,
      );
      expect(
        oversizedPutExplicitLen.status,
        `cycle ${cycle} oversized PUT Content-Length`,
      ).toBe(403);
      expect(
        oversizedPutExplicitLen.headers.connection,
        `cycle ${cycle} oversized PUT CL conn`,
      ).toBe("close");

      const oversizedPatchRejected = await httpReq(
        listenPort,
        "PATCH",
        "/v0/tenants/ten_1/voice-settings",
        authHeaders,
        oversizedPatchBody,
        keepAliveAgent,
      );
      expect(
        oversizedPatchRejected.status,
        `cycle ${cycle} oversized PATCH`,
      ).toBe(400);
      expect(
        oversizedPatchRejected.headers.connection,
        `cycle ${cycle} oversized PATCH conn`,
      ).toBe("close");
      expect(upstreamCalls).toHaveLength(0);

      const patchAfterOversized = await httpReq(
        listenPort,
        "PATCH",
        "/v0/tenants/ten_1/voice-settings",
        authHeaders,
        '{"custom_vocabulary":["LingerX"]}',
        keepAliveAgent,
      );
      expect(
        patchAfterOversized.status,
        `cycle ${cycle} valid PATCH after oversized`,
      ).toBe(200);
      expect(upstreamCalls).toHaveLength(1);
      expect(upstreamCalls[0]!.body).toBe('{"custom_vocabulary":["LingerX"]}');
    }

    // 6. Stalled chunked body on a rejected route settles cleanly at the bounded
    //    drain timeout with connection: close and never blocks subsequent requests.
    upstreamCalls.length = 0;
    const stalledResult = await new Promise<{
      status: number;
      connection: string | undefined;
    }>((resolve, reject) => {
      const req = http.request(
        {
          hostname: "127.0.0.1",
          port: listenPort,
          method: "PUT",
          path: "/v0/tenants/ten_1/voice-settings",
          headers: authHeaders,
          agent: keepAliveAgent,
        },
        (res) => {
          res.on("data", () => {});
          res.on("end", () => {
            const out = {
              status: res.statusCode ?? 0,
              connection: res.headers.connection,
            };
            req.destroy();
            resolve(out);
          });
        },
      );
      req.on("error", (err) => {
        if ((err as NodeJS.ErrnoException).code === "ECONNRESET") return;
        reject(err);
      });
      req.flushHeaders();
      req.write('{"partial":');
      // Intentionally never call req.end() to trigger bounded drain timeout.
    });
    expect(stalledResult.status).toBe(403);
    expect(stalledResult.connection).toBe("close");
    expect(upstreamCalls).toHaveLength(0);

    const patchAfterStalled = await httpReq(
      listenPort,
      "PATCH",
      "/v0/tenants/ten_1/voice-settings",
      authHeaders,
      '{"custom_vocabulary":["LingerX"]}',
      keepAliveAgent,
    );
    expect(patchAfterStalled.status).toBe(200);
    expect(upstreamCalls).toHaveLength(1);
  });
});
