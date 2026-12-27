import { createCipheriv } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

import { AirgapBlockedError } from "@linger/service-kit/airgap";
import { createJsonLogger } from "@linger/service-kit/node";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  clearNodeAirgapLedger,
  getNodeAirgapSnapshot,
  initNodeAirgapFromEnvOrFile,
  installNodeAirgapGlobalGuard,
  resetNodeAirgapForTest,
  setNodeAirgapEnabled,
  setNodeAirgapSyncState,
} from "../../src/airgap-runtime.js";
import { fetchSelfHosted } from "../../src/channels/providers/selfhosted-url.js";
import {
  downloadWeChatMediaItem,
  uploadWeChatMediaToCdn,
} from "../../src/channels/providers/wechat-ilink-media.js";
import {
  WeChatClawBotAdapter,
  WeChatPairingManager,
} from "../../src/channels/providers/wechat-ilink.js";
import { startChannelsService } from "../../src/channels/service.js";
import { startHttpHost } from "../../src/http-host.js";

function silentLogger() {
  return createJsonLogger({ service: "test", write: () => {} });
}

function capturingLogger(lines: string[]) {
  return createJsonLogger({
    service: "test",
    write: (line) => {
      lines.push(line);
    },
  });
}

interface RecordedRequest {
  readonly url: string;
  readonly method: string;
  readonly authorization: string | null;
}

function recordHeaders(init?: RequestInit): string | null {
  if (!init?.headers) return null;
  const headers = new Headers(init.headers);
  return headers.get("authorization");
}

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
        url: `http://127.0.0.1:${String(address.port)}`,
        close: () =>
          new Promise<void>((res) => {
            server.close(() => res());
          }),
      });
    });
  });
}

describe("WeChat ClawBot iLink & Global Undici Air-Gapped Mode security", () => {
  afterEach(() => {
    resetNodeAirgapForTest();
  });

  it("blocks all WeChat ClawBot iLink outbound paths (including notifystop) under pending sync, memory airgap, and disk airgap with zero Bearer token leaks", async () => {
    const tmpHome = fs.mkdtempSync(
      path.join(os.tmpdir(), "linger-wechat-airgap-"),
    );
    const stateFile = path.join(tmpHome, "airgap-state.json");

    try {
      initNodeAirgapFromEnvOrFile({ LINGER_HOME: tmpHome });

      const requests: RecordedRequest[] = [];
      const fetchMock: typeof fetch = vi.fn(async (input, init) => {
        const url = String(input);
        requests.push({
          url,
          method: init?.method ?? "GET",
          authorization: recordHeaders(init),
        });
        return new Response(
          JSON.stringify({
            ret: 0,
            qrcode: "qr_leak",
            qrcode_img_content: "https://ilinkai.weixin.qq.com/qr/leak",
            msgs: [],
          }),
          { status: 200 },
        );
      });

      const logLines: string[] = [];
      const logger = capturingLogger(logLines);
      const makeAdapter = () =>
        new WeChatClawBotAdapter({
          bindingId: "imc_wechat_airgap",
          botToken: "super_secret_bot_token_12345",
          remoteUserId: "user_1@im.wechat",
          fetchImpl: fetchMock,
          logger,
        });

      const makePairing = () =>
        new WeChatPairingManager({
          fetchImpl: fetchMock,
          logger,
        });

      const runAllOutboundOperations = async () => {
        const adapter = makeAdapter();
        const pairing = makePairing();

        expect(adapter.canSend()).toEqual({
          ok: false,
          errorCode: "AIRGAP_BLOCKED",
        });

        const sendRes = await adapter.sendText({
          text: "confidential message",
          roomSeq: 1,
        });
        expect(sendRes.ok).toBe(false);
        if (!sendRes.ok) {
          expect(sendRes.errorCode).toBe("AIRGAP_BLOCKED");
          expect(sendRes.confirmedNotSent).toBe(true);
        }

        const mediaRes = await adapter.sendMedia({
          filename: "secret.txt",
          mediaType: "text/plain",
          bytes: new TextEncoder().encode("secret payload"),
          roomSeq: 2,
        });
        expect(mediaRes.ok).toBe(false);
        if (!mediaRes.ok) {
          expect(mediaRes.errorCode).toBe("AIRGAP_BLOCKED");
          expect(mediaRes.confirmedNotSent).toBe(true);
        }

        await adapter.setTyping(true);

        const ac = new AbortController();
        const startPromise = adapter.start({
          signal: ac.signal,
          onInbound: async () => true,
          onStatus: async () => undefined,
        });
        ac.abort();
        await startPromise;

        await expect(pairing.startPairing()).rejects.toBeInstanceOf(
          AirgapBlockedError,
        );

        await expect(
          downloadWeChatMediaItem({
            bindingId: "imc_wechat_airgap",
            allowedOrigin: "https://ilinkai.weixin.qq.com",
            item: {
              type: 2,
              image_item: {
                media: {
                  full_url: "https://novac2c.cdn.weixin.qq.com/c2c/img",
                },
              },
            },
            imageOrdinal: 1,
            logger,
            fetchImpl: fetchMock,
          }),
        ).rejects.toBeInstanceOf(AirgapBlockedError);

        await expect(
          uploadWeChatMediaToCdn({
            bindingId: "imc_wechat_airgap",
            baseUrl: "https://ilinkai.weixin.qq.com",
            allowedOrigin: "https://ilinkai.weixin.qq.com",
            botToken: "super_secret_bot_token_12345",
            remoteUserId: "user_1@im.wechat",
            media: {
              filename: "secret.txt",
              mediaType: "text/plain",
              bytes: new TextEncoder().encode("secret payload"),
              roomSeq: 3,
            },
            logger,
            fetchImpl: fetchMock,
          }),
        ).rejects.toBeInstanceOf(AirgapBlockedError);
      };

      const assertNoSecretLeakAndCdnHost = () => {
        const snap = getNodeAirgapSnapshot();
        const serializedSnap = JSON.stringify(snap);
        expect(serializedSnap).not.toContain("super_secret_bot_token_12345");
        expect(logLines.join("\n")).not.toContain(
          "super_secret_bot_token_12345",
        );
        expect(
          snap.events.some((ev) => ev.target === "novac2c.cdn.weixin.qq.com"),
        ).toBe(true);
      };

      // Case 1: pending startup sync state (fail-closed)
      clearNodeAirgapLedger();
      setNodeAirgapSyncState("pending");
      await runAllOutboundOperations();
      expect(requests).toEqual([]);
      expect(getNodeAirgapSnapshot().blocked_count).toBeGreaterThanOrEqual(6);
      assertNoSecretLeakAndCdnHost();

      // Case 2: failed sync state (fail-closed)
      clearNodeAirgapLedger();
      setNodeAirgapSyncState("failed");
      await runAllOutboundOperations();
      expect(requests).toEqual([]);
      expect(getNodeAirgapSnapshot().blocked_count).toBeGreaterThanOrEqual(6);
      assertNoSecretLeakAndCdnHost();

      // Case 3: explicit in-memory airgap enabled
      clearNodeAirgapLedger();
      setNodeAirgapEnabled(true, "test", false);
      await runAllOutboundOperations();
      expect(requests).toEqual([]);
      expect(getNodeAirgapSnapshot().blocked_count).toBeGreaterThanOrEqual(6);
      assertNoSecretLeakAndCdnHost();

      // Case 4: disk-persisted airgap activation written by desktop while synced/off in memory
      setNodeAirgapEnabled(false, "test", false);
      clearNodeAirgapLedger();
      fs.writeFileSync(
        stateFile,
        JSON.stringify({
          version: 1,
          enabled: true,
          source: "desktop",
          updatedAt: new Date().toISOString(),
        }),
      );
      await runAllOutboundOperations();
      expect(requests).toEqual([]);
      expect(getNodeAirgapSnapshot().blocked_count).toBeGreaterThanOrEqual(6);
      assertNoSecretLeakAndCdnHost();
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it("aborts in-flight getUpdates long-poll immediately on Airgap activation and skips notifystop without leaking Bearer token", async () => {
    const requests: RecordedRequest[] = [];
    let pollStartedResolve!: () => void;
    const pollStarted = new Promise<void>((resolve) => {
      pollStartedResolve = resolve;
    });

    const fetchMock: typeof fetch = vi.fn((input, init) => {
      const url = String(input);
      requests.push({
        url,
        method: init?.method ?? "GET",
        authorization: recordHeaders(init),
      });
      if (url.includes("notifystart")) {
        return Promise.resolve(
          new Response(JSON.stringify({ ret: 0 }), { status: 200 }),
        );
      }
      if (url.includes("getupdates")) {
        pollStartedResolve();
        return new Promise<Response>((_resolve, reject) => {
          const signal = init?.signal;
          const onAbort = () =>
            reject(signal?.reason ?? new DOMException("Aborted", "AbortError"));
          if (signal?.aborted) {
            onAbort();
            return;
          }
          signal?.addEventListener("abort", onAbort, { once: true });
        });
      }
      return Promise.resolve(
        new Response(JSON.stringify({ ret: 0 }), { status: 200 }),
      );
    });

    const logLines: string[] = [];
    const adapter = new WeChatClawBotAdapter({
      bindingId: "imc_live_airgap",
      botToken: "live_secret_token",
      remoteUserId: "u1@im.wechat",
      fetchImpl: fetchMock,
      logger: capturingLogger(logLines),
    });

    const ac = new AbortController();
    const startPromise = adapter.start({
      signal: ac.signal,
      onInbound: async () => true,
      onStatus: async () => undefined,
    });

    await pollStarted;
    setNodeAirgapEnabled(true, "desktop", false);
    await startPromise;

    const endpoints = requests.map((r) => new URL(r.url).pathname);
    expect(endpoints).toEqual([
      "/ilink/bot/msg/notifystart",
      "/ilink/bot/getupdates",
    ]);
    expect(endpoints.some((p) => p.includes("notifystop"))).toBe(false);
    expect(getNodeAirgapSnapshot().blocked_count).toBeGreaterThanOrEqual(1);
    expect(
      getNodeAirgapSnapshot().activity_events.length,
    ).toBeGreaterThanOrEqual(2);
    expect(JSON.stringify(getNodeAirgapSnapshot())).not.toContain(
      "live_secret_token",
    );
    expect(logLines.join("\n")).not.toContain("live_secret_token");
  });

  it("aborts in-flight getUpdates long-poll automatically and suppresses notifystop when desktop activates airgap on disk only", async () => {
    const tmpHome = fs.mkdtempSync(
      path.join(os.tmpdir(), "linger-wechat-disk-stop-"),
    );
    const stateFile = path.join(tmpHome, "airgap-state.json");

    try {
      initNodeAirgapFromEnvOrFile({ LINGER_HOME: tmpHome });

      const requests: RecordedRequest[] = [];
      const logLines: string[] = [];
      let pollStartedResolve!: () => void;
      const pollStarted = new Promise<void>((resolve) => {
        pollStartedResolve = resolve;
      });

      const fetchMock: typeof fetch = vi.fn((input, init) => {
        const url = String(input);
        requests.push({
          url,
          method: init?.method ?? "GET",
          authorization: recordHeaders(init),
        });
        if (url.includes("notifystart")) {
          return Promise.resolve(
            new Response(JSON.stringify({ ret: 0 }), { status: 200 }),
          );
        }
        if (url.includes("getupdates")) {
          pollStartedResolve();
          return new Promise<Response>((_resolve, reject) => {
            const signal = init?.signal;
            const onAbort = () =>
              reject(
                signal?.reason ?? new DOMException("Aborted", "AbortError"),
              );
            if (signal?.aborted) {
              onAbort();
              return;
            }
            signal?.addEventListener("abort", onAbort, { once: true });
          });
        }
        return Promise.resolve(
          new Response(JSON.stringify({ ret: 0 }), { status: 200 }),
        );
      });

      const adapter = new WeChatClawBotAdapter({
        bindingId: "imc_disk_stop",
        botToken: "disk_secret_token",
        remoteUserId: "u1@im.wechat",
        fetchImpl: fetchMock,
        logger: capturingLogger(logLines),
      });

      const ac = new AbortController();
      const startPromise = adapter.start({
        signal: ac.signal,
        onInbound: async () => true,
        onStatus: async () => undefined,
      });

      await pollStarted;
      // Desktop writes airgap-state.json on disk without calling PUT or ac.abort().
      fs.writeFileSync(
        stateFile,
        JSON.stringify({
          version: 1,
          enabled: true,
          source: "desktop",
          updatedAt: new Date().toISOString(),
        }),
      );
      await startPromise;

      expect(ac.signal.aborted).toBe(false);
      expect(requests.some((r) => r.url.includes("notifystop"))).toBe(false);
      expect(getNodeAirgapSnapshot().blocked_count).toBeGreaterThanOrEqual(1);
      expect(JSON.stringify(getNodeAirgapSnapshot())).not.toContain(
        "disk_secret_token",
      );
      expect(logLines.join("\n")).not.toContain("disk_secret_token");
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it("aborts in-flight WeChat QR pairing poll and blocks pollPairing/submitVerifyCode under Airgap", async () => {
    let statusStartedResolve!: () => void;
    const statusStarted = new Promise<void>((resolve) => {
      statusStartedResolve = resolve;
    });
    let statusFetchCount = 0;
    const statusUrls: string[] = [];

    const fetchMock: typeof fetch = vi.fn((input, init) => {
      const url = String(input);
      if (url.includes("get_bot_qrcode")) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              qrcode: "qr_live_1",
              qrcode_img_content: "https://ilinkai.weixin.qq.com/qr/1",
            }),
            { status: 200 },
          ),
        );
      }
      statusFetchCount += 1;
      statusUrls.push(url);
      if (statusFetchCount === 1) {
        statusStartedResolve();
        return new Promise<Response>((_resolve, reject) => {
          const signal = init?.signal;
          const onAbort = () =>
            reject(signal?.reason ?? new DOMException("Aborted", "AbortError"));
          if (signal?.aborted) {
            onAbort();
            return;
          }
          signal?.addEventListener("abort", onAbort, { once: true });
        });
      }
      return Promise.resolve(
        new Response(JSON.stringify({ status: "wait" }), { status: 200 }),
      );
    });

    const pairing = new WeChatPairingManager({
      fetchImpl: fetchMock,
      logger: silentLogger(),
    });
    const started = await pairing.startPairing();
    const pollPromise = pairing.pollPairing(started.pairingId);
    await statusStarted;

    setNodeAirgapEnabled(true, "desktop", false);
    const pollRes = await pollPromise;
    expect(pollRes).toEqual({
      pairingId: started.pairingId,
      provider: "wechat",
      status: "failed",
      errorCode: "AIRGAP_BLOCKED",
    });

    // Subsequent pollPairing and submitVerifyCode must make zero outbound requests.
    const countAfterAbort = statusFetchCount;
    const blockedPoll = await pairing.pollPairing(started.pairingId);
    expect(blockedPoll?.status).toBe("failed");
    expect(blockedPoll?.errorCode).toBe("AIRGAP_BLOCKED");

    const blockedVerify = await pairing.submitVerifyCode(
      started.pairingId,
      "123456",
    );
    expect(blockedVerify?.status).toBe("failed");
    expect(blockedVerify?.errorCode).toBe("AIRGAP_BLOCKED");
    expect(statusFetchCount).toBe(countAfterAbort);

    // After Airgap is disabled, the rejected verify_code must NOT be replayed on the next poll.
    setNodeAirgapEnabled(false, "desktop", false);
    const resumedPoll = await pairing.pollPairing(started.pairingId);
    expect(resumedPoll?.status).toBe("waiting_scan");
    expect(statusFetchCount).toBe(countAfterAbort + 1);
    const resumedUrl = statusUrls.at(-1)!;
    expect(resumedUrl).not.toContain("verify_code");
    expect(resumedUrl).not.toContain("123456");
  });

  it("rejects a WeChat pairing poll response if Airgap turns ON right as ilinkGet resolves", async () => {
    const fetchMock: typeof fetch = vi.fn(async (input) => {
      const url = String(input);
      if (url.includes("get_bot_qrcode")) {
        return new Response(
          JSON.stringify({
            qrcode: "qr_post_await",
            qrcode_img_content: "https://ilinkai.weixin.qq.com/qr/post-await",
          }),
          { status: 200 },
        );
      }
      // Simulate Airgap turning ON just before the already-resolved response returns.
      setNodeAirgapEnabled(true, "desktop", false);
      return new Response(
        JSON.stringify({
          status: "confirmed",
          bot_token: "must_not_return_token",
          ilink_bot_id: "bot_1",
        }),
        { status: 200 },
      );
    });

    const pairing = new WeChatPairingManager({
      fetchImpl: fetchMock,
      logger: silentLogger(),
    });
    const started = await pairing.startPairing();
    const pollRes = await pairing.pollPairing(started.pairingId);
    expect(pollRes).toEqual({
      pairingId: started.pairingId,
      provider: "wechat",
      status: "failed",
      errorCode: "AIRGAP_BLOCKED",
    });
    expect(JSON.stringify(pollRes)).not.toContain("must_not_return_token");
  });

  it("emits only a single failed activity event (not complete then failed) when WeChat media AES decryption fails", async () => {
    const validKey = Buffer.alloc(16, 7);
    const fetchMock: typeof fetch = vi.fn(
      async () => new Response(new Uint8Array(15).fill(0xab), { status: 200 }),
    );

    clearNodeAirgapLedger();
    const attachment = await downloadWeChatMediaItem({
      bindingId: "imc_decrypt_fail",
      allowedOrigin: "https://ilinkai.weixin.qq.com",
      item: {
        type: 2,
        image_item: {
          media: {
            full_url: "https://novac2c.cdn.weixin.qq.com/c2c/corrupt-15b",
            aes_key: validKey.toString("base64"),
            encrypt_type: 1,
          },
        },
      },
      imageOrdinal: 1,
      logger: silentLogger(),
      fetchImpl: fetchMock,
    });
    expect(attachment).toBeUndefined();

    const snap = getNodeAirgapSnapshot();
    expect(snap.activity_events).toHaveLength(1);
    expect(snap.activity_events[0]).toMatchObject({
      source: "channel",
      kind: "media",
      target: "novac2c.cdn.weixin.qq.com",
      received: 15,
      state: "failed",
    });
  });

  it("records network activity events for normal non-Airgap WeChat pairing, messaging, media, and graceful shutdown", async () => {
    const validKey = Buffer.alloc(16, 9);
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);
    const cipher = createCipheriv("aes-128-ecb", validKey, null);
    const encryptedPng = Buffer.concat([
      cipher.update(pngBytes),
      cipher.final(),
    ]);

    const controller = new AbortController();
    let polled = false;
    const fetchMock: typeof fetch = vi.fn(async (input) => {
      const url = String(input);
      if (url.includes("get_bot_qrcode")) {
        return new Response(
          JSON.stringify({
            qrcode: "qr_ok",
            qrcode_img_content: "https://ilinkai.weixin.qq.com/qr/ok",
          }),
          { status: 200 },
        );
      }
      if (url.includes("get_qrcode_status")) {
        return new Response(JSON.stringify({ status: "wait" }), {
          status: 200,
        });
      }
      if (url.includes("getupdates")) {
        if (!polled) {
          polled = true;
          return new Response(
            JSON.stringify({
              ret: 0,
              get_updates_buf: "buf_act",
              msgs: [
                {
                  message_id: "m_act",
                  from_user_id: "u1@im.wechat",
                  message_type: 1,
                  item_list: [
                    {
                      type: 2,
                      image_item: {
                        media: {
                          full_url:
                            "https://novac2c.cdn.weixin.qq.com/c2c/okpng",
                          aes_key: validKey.toString("base64"),
                          encrypt_type: 1,
                        },
                      },
                    },
                  ],
                },
              ],
            }),
            { status: 200 },
          );
        }
        controller.abort();
        return new Response(JSON.stringify({ ret: 0, msgs: [] }), {
          status: 200,
        });
      }
      if (url.includes("novac2c.cdn.weixin.qq.com/c2c/okpng")) {
        return new Response(encryptedPng, { status: 200 });
      }
      if (url.includes("getuploadurl")) {
        return new Response(
          JSON.stringify({
            upload_full_url:
              "https://novac2c.cdn.weixin.qq.com/c2c/upload?ok=1",
          }),
          { status: 200 },
        );
      }
      if (url.includes("novac2c.cdn.weixin.qq.com/c2c/upload")) {
        return new Response("", {
          status: 200,
          headers: { "x-encrypted-param": "enc_ok" },
        });
      }
      if (url.includes("getconfig")) {
        return new Response(
          JSON.stringify({ ret: 0, typing_ticket: "ticket_1" }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ ret: 0, message_id: "m_out" }), {
        status: 200,
      });
    });

    const pairing = new WeChatPairingManager({
      fetchImpl: fetchMock,
      logger: silentLogger(),
    });
    const started = await pairing.startPairing();
    expect(started.status).toBe("waiting_scan");
    expect((await pairing.pollPairing(started.pairingId))?.status).toBe(
      "waiting_scan",
    );

    const adapter = new WeChatClawBotAdapter({
      bindingId: "imc_audit",
      botToken: "tok_ok",
      remoteUserId: "u1@im.wechat",
      fetchImpl: fetchMock,
      logger: silentLogger(),
    });
    await adapter.start({
      signal: controller.signal,
      onInbound: async () => true,
      onStatus: async () => undefined,
    });
    expect((await adapter.sendText({ text: "hello", roomSeq: 1 })).ok).toBe(
      true,
    );
    expect(
      (
        await adapter.sendMedia({
          filename: "note.txt",
          mediaType: "text/plain",
          bytes: new TextEncoder().encode("hi"),
          roomSeq: 2,
        })
      ).ok,
    ).toBe(true);
    await adapter.setTyping(true);

    const snap = getNodeAirgapSnapshot();
    expect(snap.blocked_count).toBe(0);
    expect(snap.activity_events.length).toBeGreaterThanOrEqual(10);
    expect(snap.activity_events.every((e) => e.source === "channel")).toBe(
      true,
    );
    const kinds = new Set(snap.activity_events.map((e) => e.kind));
    expect(kinds.has("auth")).toBe(true);
    expect(kinds.has("sync")).toBe(true);
    expect(kinds.has("text")).toBe(true);
    expect(kinds.has("media")).toBe(true);
    expect(
      snap.activity_events.some(
        (e) => e.kind === "media" && e.target === "novac2c.cdn.weixin.qq.com",
      ),
    ).toBe(true);
    expect(JSON.stringify(snap)).not.toContain("tok_ok");
  });

  it("blocks direct fetchSelfHosted calls under Airgap without DNS lookup or custom-Agent bypass", async () => {
    const lookupMock = vi.fn(async () => [
      { address: "93.184.216.34", family: 4 as const },
    ]);
    const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));

    setNodeAirgapSyncState("pending");
    await expect(
      fetchSelfHosted(
        "https://chat.example.com/api/v4/users/me",
        { method: "GET" },
        false,
        fetchMock,
        lookupMock,
      ),
    ).rejects.toBeInstanceOf(AirgapBlockedError);
    expect(lookupMock).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();

    // Lookup-time airgap guard in the custom Agent branch when Airgap flips ON after pre-validation.
    setNodeAirgapEnabled(false, "desktop", false);
    clearNodeAirgapLedger();
    lookupMock.mockClear();
    let customAgentErr: unknown;
    try {
      await fetchSelfHosted(
        "https://chat.example.com/api/v4/users/me",
        { method: "GET", signal: AbortSignal.timeout(2000) },
        false,
        undefined,
        lookupMock,
        () => {
          setNodeAirgapEnabled(true, "desktop", false);
        },
      );
    } catch (err) {
      customAgentErr = err;
    }
    expect(customAgentErr).toBeDefined();
    const cause = (customAgentErr as { cause?: { code?: string } })?.cause;
    expect(cause).toBeInstanceOf(AirgapBlockedError);
    expect(cause?.code).toBe("AIRGAP_BLOCKED");
    // lookupMock ran once for pre-validation before Airgap flipped ON, and 0 times at connect time.
    expect(lookupMock).toHaveBeenCalledTimes(1);
    expect(getNodeAirgapSnapshot().blocked_count).toBeGreaterThanOrEqual(1);
  });

  it("enforces fail-closed global Undici guard for disk-activated airgap and pending/failed sync states while permitting strict loopback", async () => {
    const tmpHome = fs.mkdtempSync(
      path.join(os.tmpdir(), "linger-undici-airgap-"),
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
      installNodeAirgapGlobalGuard();

      // 1. Pending startup state must block external fetch() and permit strict loopback.
      setNodeAirgapSyncState("pending");
      const beforePending = getNodeAirgapSnapshot().blocked_count;
      let pendingErr: unknown;
      try {
        await fetch("http://192.0.2.1:81/pending-sync-probe", {
          signal: AbortSignal.timeout(1500),
        });
      } catch (err) {
        pendingErr = err;
      }
      expect(pendingErr).toBeDefined();
      const pendingCauseCode = (
        pendingErr as { cause?: { code?: string }; code?: string }
      )?.cause?.code;
      expect(pendingCauseCode).toBe("AIRGAP_BLOCKED");
      expect(getNodeAirgapSnapshot().blocked_count - beforePending).toBe(1);

      const loopbackPendingRes = await fetch(`${localSrv.url}/health`);
      expect(loopbackPendingRes.status).toBe(200);
      expect(loopbackHits).toBe(1);

      // 2. Failed sync state must also block external fetch().
      setNodeAirgapSyncState("failed");
      const beforeFailed = getNodeAirgapSnapshot().blocked_count;
      let failedErr: unknown;
      try {
        await fetch("http://192.0.2.1:81/failed-sync-probe", {
          signal: AbortSignal.timeout(1500),
        });
      } catch (err) {
        failedErr = err;
      }
      expect((failedErr as { cause?: { code?: string } })?.cause?.code).toBe(
        "AIRGAP_BLOCKED",
      );
      expect(getNodeAirgapSnapshot().blocked_count - beforeFailed).toBe(1);

      // 3. After synced + disabled in memory, writing enabled:true to disk must immediately block external fetch().
      setNodeAirgapEnabled(false, "test", false);
      const beforeDisk = getNodeAirgapSnapshot().blocked_count;
      fs.writeFileSync(
        stateFile,
        JSON.stringify({
          version: 1,
          enabled: true,
          source: "desktop",
          updatedAt: new Date().toISOString(),
        }),
      );
      let diskErr: unknown;
      try {
        await fetch("http://192.0.2.1:81/disk-airgap-probe", {
          signal: AbortSignal.timeout(1500),
        });
      } catch (err) {
        diskErr = err;
      }
      expect((diskErr as { cause?: { code?: string } })?.cause?.code).toBe(
        "AIRGAP_BLOCKED",
      );
      expect(getNodeAirgapSnapshot().blocked_count - beforeDisk).toBe(1);

      // Loopback continues to work under disk-activated airgap.
      const loopbackDiskRes = await fetch(`${localSrv.url}/health`);
      expect(loopbackDiskRes.status).toBe(200);
      expect(loopbackHits).toBe(2);
    } finally {
      await localSrv.close();
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it("aborts in-flight sendText and halts multi-step sendMedia immediately when Airgap turns ON mid-flight", async () => {
    let sendStartedResolve!: () => void;
    const sendStarted = new Promise<void>((resolve) => {
      sendStartedResolve = resolve;
    });
    const seenUrls: string[] = [];

    const fetchMock: typeof fetch = vi.fn((input, init) => {
      const url = String(input);
      seenUrls.push(url);
      if (url.includes("sendmessage")) {
        sendStartedResolve();
        return new Promise<Response>((_resolve, reject) => {
          const signal = init?.signal;
          const onAbort = () =>
            reject(signal?.reason ?? new DOMException("Aborted", "AbortError"));
          if (signal?.aborted) {
            onAbort();
            return;
          }
          signal?.addEventListener("abort", onAbort, { once: true });
        });
      }
      if (url.includes("getuploadurl")) {
        // Flip Airgap ON after upload URL is returned; CDN upload and sendmessage must NOT execute.
        setNodeAirgapEnabled(true, "desktop", false);
        return Promise.resolve(
          new Response(
            JSON.stringify({
              upload_full_url:
                "https://novac2c.cdn.weixin.qq.com/c2c/upload?mid=1",
            }),
            { status: 200 },
          ),
        );
      }
      return Promise.resolve(new Response("{}", { status: 200 }));
    });

    const adapter = new WeChatClawBotAdapter({
      bindingId: "imc_midflight",
      botToken: "midflight_secret",
      remoteUserId: "u1@im.wechat",
      fetchImpl: fetchMock,
      logger: silentLogger(),
    });

    // Mid-flight abort during sendText
    const sendPromise = adapter.sendText({ text: "hello", roomSeq: 1 });
    await sendStarted;
    setNodeAirgapEnabled(true, "desktop", false);
    const sendRes = await sendPromise;
    expect(sendRes.ok).toBe(false);
    if (!sendRes.ok) {
      expect(sendRes.errorCode).toBe("AIRGAP_BLOCKED");
      expect(sendRes.retryable).toBe(false);
    }

    // Re-enable normal mode, then flip Airgap ON between getuploadurl and CDN upload
    setNodeAirgapEnabled(false, "desktop", false);
    seenUrls.length = 0;
    const mediaRes = await adapter.sendMedia({
      filename: "doc.txt",
      mediaType: "text/plain",
      bytes: new TextEncoder().encode("secret bytes"),
      roomSeq: 2,
    });
    expect(mediaRes.ok).toBe(false);
    if (!mediaRes.ok) {
      expect(mediaRes.errorCode).toBe("AIRGAP_BLOCKED");
      expect(mediaRes.retryable).toBe(false);
    }
    expect(seenUrls).toHaveLength(1);
    expect(seenUrls[0]).toContain("getuploadurl");
  });

  it("maps mid-request AirgapBlockedError from WeChat pairing routes to HTTP 403 AIRGAP_BLOCKED", async () => {
    const httpHost = await startHttpHost({ host: "127.0.0.1", port: 0 });
    const token = "channels-test-token";
    const service = await startChannelsService({
      http: httpHost,
      logger: silentLogger(),
      requireAirgapSync: false,
      config: {
        teamHubBaseUrl: "http://127.0.0.1:4318",
        teamHubCredential: undefined,
        managementCredential: token,
      },
      pairingProviders: [
        {
          provider: "wechat",
          async startPairing() {
            throw new AirgapBlockedError();
          },
          async pollPairing() {
            throw new AirgapBlockedError();
          },
          async submitVerifyCode() {
            throw new AirgapBlockedError();
          },
        },
      ],
    });
    httpHost.finishStartup();

    try {
      const startRes = await fetch(`${httpHost.url}/v1/channels/pairings`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ provider: "wechat" }),
      });
      expect(startRes.status).toBe(403);
      const startJson = (await startRes.json()) as {
        error?: { code?: string };
      };
      expect(startJson.error?.code).toBe("AIRGAP_BLOCKED");

      const pollRes = await fetch(
        `${httpHost.url}/v1/channels/pairings/wxp_123`,
        {
          method: "GET",
          headers: { Authorization: `Bearer ${token}` },
        },
      );
      expect(pollRes.status).toBe(403);

      const verifyRes = await fetch(
        `${httpHost.url}/v1/channels/pairings/wxp_123/verify-code`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ verify_code: "123456" }),
        },
      );
      expect(verifyRes.status).toBe(403);
    } finally {
      await service.stop();
      await httpHost.close();
    }
  });
});
