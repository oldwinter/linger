import { createHmac } from "node:crypto";
import { EventEmitter } from "node:events";
import { request as httpRequest } from "node:http";
import { createConnection } from "node:net";
import {
  RoomEvent,
  type AudioFrame,
  type AudioSource,
  type LocalAudioTrack,
  type RemoteAudioTrack,
  type Room,
} from "@livekit/rtc-node";
import { afterEach, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import {
  VoiceBridge,
  type BridgeLimits,
  type BridgeMedia,
  type BridgeMediaHandlers,
} from "./bridge.js";
import { connectLiveKitMedia } from "./bridge-livekit.js";
import { startBridgeServer } from "./bridge-server.js";

const apiKey = "devkey";
const apiSecret = "bridge-test-secret-of-at-least-32-bytes";
const token = "bridge-token";
const livekitUrl = "ws://127.0.0.1:17880";

function grant(
  voiceSessionId: string,
  generation = 1,
  options: {
    secret?: string;
    expiresInSeconds?: number;
    notBeforeOffsetSeconds?: number;
    purpose?: string;
    phoneId?: string;
  } = {},
) {
  const encode = (value: unknown) =>
    Buffer.from(JSON.stringify(value)).toString("base64url");
  const head = encode({ alg: "HS256", typ: "JWT" });
  const nowSec = Math.floor(Date.now() / 1_000);
  const body = encode({
    iss: apiKey,
    sub: `publisher-${voiceSessionId}`,
    exp: nowSec + (options.expiresInSeconds ?? 600),
    ...(options.notBeforeOffsetSeconds !== undefined
      ? { nbf: nowSec + options.notBeforeOffsetSeconds }
      : {}),
    video: { room: `voice-${voiceSessionId}`, roomJoin: true },
    attributes: {
      "linger.voice_generation": String(generation),
      ...(options.purpose ? { "linger.voice_purpose": options.purpose } : {}),
      ...(options.phoneId ? { "linger.voice_phone_id": options.phoneId } : {}),
    },
  });
  const signature = createHmac("sha256", options.secret ?? apiSecret)
    .update(`${head}.${body}`)
    .digest("base64url");
  return `${head}.${body}.${signature}`;
}

/** 100 ms of PCM whose every sample is the sequence number, behind it. */
function frame(seq: number, samples = 2_400) {
  const bytes = Buffer.alloc(4 + samples * 2);
  bytes.writeUInt32BE(seq, 0);
  for (let index = 0; index < samples; index += 1)
    bytes.writeInt16LE(seq, 4 + index * 2);
  return bytes;
}

class FakeMedia implements BridgeMedia {
  readonly trackSid: string;
  readonly captured: Int16Array[] = [];
  readonly published: unknown[] = [];
  closed = false;
  queuedMs = 0;
  #gate?: Promise<void>;
  #open?: () => void;
  constructor(
    readonly handlers: BridgeMediaHandlers,
    readonly input: { url: string; credential: string; purpose: string },
    index: number,
  ) {
    this.trackSid = `TR_${index}`;
  }
  hold() {
    this.#gate = new Promise((resolve) => {
      this.#open = resolve;
    });
  }
  release() {
    this.#open?.();
    this.#gate = undefined;
  }
  /** The sequence numbers whose audio reached the track, in order. */
  sequences() {
    const seqs: number[] = [];
    for (const samples of this.captured)
      if (seqs.at(-1) !== samples[0]) seqs.push(samples[0]!);
    return seqs;
  }
  samples() {
    return this.captured.reduce((total, samples) => total + samples.length, 0);
  }
  async capture(samples: Int16Array) {
    await this.#gate;
    this.captured.push(samples);
  }
  async publishLive(payload: unknown) {
    this.published.push(payload);
  }
  async close() {
    this.closed = true;
  }
}

const servers: Array<{ close(): Promise<void> }> = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

async function bridge(limits: Partial<BridgeLimits> = {}) {
  const media: FakeMedia[] = [];
  const connect = vi.fn(
    async (input: {
      url: string;
      credential: string;
      purpose: string;
      handlers: BridgeMediaHandlers;
    }) => {
      const created = new FakeMedia(input.handlers, input, media.length);
      media.push(created);
      return created;
    },
  );
  const logged: unknown[] = [];
  const server = await startBridgeServer({
    port: 0,
    token,
    livekitUrl,
    livekitApiKey: apiKey,
    livekitApiSecret: apiSecret,
    connect,
    logger: {
      log: (...entry: unknown[]) => logged.push(entry),
      child() {
        return this;
      },
    },
    limits: { ackIntervalMs: 20, ...limits },
  });
  servers.push(server);
  const open = async (
    phoneId = "phone_1",
    authorization = `Bearer ${token}`,
  ) => {
    const socket = new WebSocket(
      `ws://127.0.0.1:${server.port}/v1/voice-bridge`,
      { headers: { authorization, "x-linger-phone-id": phoneId } },
    );
    const texts: Array<Record<string, unknown>> = [];
    const binaries: Buffer[] = [];
    let closed: { code: number } | undefined;
    socket.on("message", (data, isBinary) => {
      if (isBinary) binaries.push(data as Buffer);
      else texts.push(JSON.parse((data as Buffer).toString("utf8")));
    });
    socket.on("close", (code) => {
      closed = { code };
    });
    await new Promise<void>((resolve, reject) => {
      socket.once("open", () => resolve());
      socket.once("error", reject);
    });
    return {
      socket,
      texts,
      binaries,
      closed: () => closed,
      start: (fields: Record<string, unknown>) =>
        socket.send(
          JSON.stringify({ type: "start", sample_rate: 24_000, ...fields }),
        ),
      text: async (type: string) => {
        await vi.waitFor(() =>
          expect(texts.some((message) => message.type === type)).toBe(true),
        );
        return texts.find((message) => message.type === type)!;
      },
      lastAck: () =>
        texts.filter((message) => message.type === "ack").at(-1)?.through,
    };
  };
  return { server, media, connect, open, logged };
}

const id = "voice_session_1";

describe("Voice Bridge", () => {
  it("refuses a socket without the node-services token", async () => {
    const test = await bridge();
    await expect(test.open("phone_1", "Bearer wrong")).rejects.toThrow(/401/);
  });

  it("joins the configured LiveKit with the phone's grant and reports the generation", async () => {
    const test = await bridge();
    const phone = await test.open();
    const credential = grant(id, 3);
    phone.start({
      voice_session_id: id,
      credential,
      purpose: "chat_dictation",
      endpoint: "wss://attacker.example",
    });
    expect(await phone.text("published")).toEqual({
      type: "published",
      track_sid: "TR_0",
      generation: 3,
    });
    expect(test.connect).toHaveBeenCalledWith(
      expect.objectContaining({
        url: livekitUrl,
        credential,
        voiceSessionId: id,
        purpose: "chat_dictation",
      }),
    );
  });

  it("refuses a grant this computer did not sign or for another session", async () => {
    const test = await bridge();
    const forged = await test.open();
    forged.start({
      voice_session_id: id,
      credential: grant(id, 1, {
        secret: "another-secret-of-at-least-32-bytes",
      }),
      purpose: "chat_dictation",
    });
    expect(await forged.text("error")).toEqual({
      type: "error",
      code: "CREDENTIAL_INVALID",
    });
    const other = await test.open();
    other.start({
      voice_session_id: id,
      credential: grant("voice_session_2"),
      purpose: "chat_dictation",
    });
    expect((await other.text("error")).code).toBe("CREDENTIAL_INVALID");
    expect(test.connect).not.toHaveBeenCalled();
  });

  it("plays each sequence number once and acknowledges what it played", async () => {
    const test = await bridge();
    const phone = await test.open();
    phone.start({
      voice_session_id: id,
      credential: grant(id),
      purpose: "chat_dictation",
    });
    await phone.text("published");
    for (const seq of [0, 1, 1, 0, 2]) phone.socket.send(frame(seq));
    await vi.waitFor(() => expect(phone.lastAck()).toBe(2));
    const media = test.media[0]!;
    expect(media.sequences()).toEqual([0, 1, 2]);
    expect(media.samples()).toBe(3 * 2_400);
    // The AudioSource takes 20 ms frames.
    expect(media.captured.every((samples) => samples.length === 480)).toBe(
      true,
    );
  });

  it("acknowledges the last audio only once LiveKit has played it out", async () => {
    const test = await bridge();
    const phone = await test.open();
    phone.start({
      voice_session_id: id,
      credential: grant(id),
      purpose: "chat_dictation",
    });
    await phone.text("published");
    const media = test.media[0]!;
    media.queuedMs = 30;
    phone.socket.send(frame(0));
    phone.socket.send(frame(1));
    await vi.waitFor(() => expect(media.sequences()).toEqual([0, 1]));
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(phone.lastAck() ?? -1).toBeLessThan(1);
    media.queuedMs = 0;
    await vi.waitFor(() => expect(phone.lastAck()).toBe(1), { timeout: 2_000 });
  });

  it("holds the Room after a drop and resumes without replaying played audio", async () => {
    const test = await bridge();
    const credential = grant(id);
    const first = await test.open();
    first.start({
      voice_session_id: id,
      credential,
      purpose: "hardware_control",
    });
    await first.text("published");
    first.socket.send(frame(0));
    first.socket.send(frame(1));
    await vi.waitFor(() => expect(first.lastAck()).toBe(1));
    first.socket.terminate();
    await vi.waitFor(() => expect(test.server.bridge.sessionCount).toBe(1));

    const second = await test.open();
    second.start({
      voice_session_id: id,
      credential,
      purpose: "hardware_control",
      resume_from: 1,
    });
    expect((await second.text("published")).track_sid).toBe("TR_0");
    await vi.waitFor(() => expect(second.lastAck()).toBe(1));
    second.socket.send(frame(1));
    second.socket.send(frame(2));
    await vi.waitFor(() => expect(second.lastAck()).toBe(2));
    expect(test.media[0]!.sequences()).toEqual([0, 1, 2]);
    expect(test.connect).toHaveBeenCalledTimes(1);
    expect(test.media[0]!.closed).toBe(false);
  });

  it("replaces an older socket of the same session and ignores its frames", async () => {
    const test = await bridge();
    const credential = grant(id);
    const older = await test.open();
    older.start({
      voice_session_id: id,
      credential,
      purpose: "chat_dictation",
    });
    await older.text("published");
    const newer = await test.open();
    newer.start({
      voice_session_id: id,
      credential,
      purpose: "chat_dictation",
      resume_from: 0,
    });
    await newer.text("published");
    await vi.waitFor(() => expect(older.closed()?.code).toBe(4001));
    newer.socket.send(frame(0));
    await vi.waitFor(() => expect(newer.lastAck()).toBe(0));
    expect(test.media[0]!.sequences()).toEqual([0]);
  });

  it("lets only the same phone resume a session", async () => {
    const test = await bridge();
    const credential = grant(id);
    const owner = await test.open("phone_1");
    owner.start({
      voice_session_id: id,
      credential,
      purpose: "chat_dictation",
    });
    await owner.text("published");
    const stranger = await test.open("phone_2");
    stranger.start({
      voice_session_id: id,
      credential,
      purpose: "chat_dictation",
      resume_from: 0,
    });
    expect((await stranger.text("error")).code).toBe("SESSION_MISMATCH");
    expect(owner.closed()).toBeUndefined();
  });

  it("drops Live audio more than a second behind the newest", async () => {
    const test = await bridge();
    const phone = await test.open();
    phone.start({
      voice_session_id: id,
      credential: grant(id),
      purpose: "chat_live",
    });
    await phone.text("published");
    const media = test.media[0]!;
    media.hold();
    for (let seq = 0; seq < 30; seq += 1) phone.socket.send(frame(seq));
    await new Promise((resolve) => setTimeout(resolve, 150));
    media.release();
    await vi.waitFor(() => expect(phone.lastAck()).toBe(29));
    // At most the frame already playing comes before the newest second.
    const played = media.sequences();
    expect(played.slice(-10)).toEqual([20, 21, 22, 23, 24, 25, 26, 27, 28, 29]);
    expect(played.length).toBeLessThanOrEqual(11);
  });

  it("refuses dictation audio past its backlog and keeps the session", async () => {
    const test = await bridge({ backlogMs: 300 });
    const phone = await test.open();
    const credential = grant(id);
    phone.start({
      voice_session_id: id,
      credential,
      purpose: "chat_dictation",
    });
    await phone.text("published");
    const media = test.media[0]!;
    media.hold();
    for (let seq = 0; seq < 6; seq += 1) phone.socket.send(frame(seq));
    expect((await phone.text("error")).code).toBe("BACKLOG_FULL");
    await vi.waitFor(() => expect(phone.closed()?.code).toBe(4000));
    expect(test.server.bridge.sessionCount).toBe(1);
    media.release();
    // The phone resends everything unacknowledged; the Bridge skips what it
    // already holds.
    const resumed = await test.open();
    resumed.start({
      voice_session_id: id,
      credential,
      purpose: "chat_dictation",
      resume_from: 0,
    });
    await resumed.text("published");
    for (let seq = 0; seq < 6; seq += 1) resumed.socket.send(frame(seq));
    await vi.waitFor(() => expect(resumed.lastAck()).toBe(5));
    expect(media.sequences()).toEqual([0, 1, 2, 3, 4, 5]);
  });

  it("moves Live events and reply audio both ways", async () => {
    const test = await bridge();
    const phone = await test.open();
    phone.start({
      voice_session_id: id,
      credential: grant(id),
      purpose: "chat_live",
    });
    await phone.text("published");
    const media = test.media[0]!;
    media.handlers.liveEvent({ type: "user_partial", text: "hé" });
    expect(await phone.text("live")).toEqual({
      type: "live",
      payload: { type: "user_partial", text: "hé" },
    });
    media.handlers.replyAudio(new Int16Array([1, -2, 3]));
    await vi.waitFor(() => expect(phone.binaries).toHaveLength(1));
    expect([
      ...new Int16Array(new Uint8Array(phone.binaries[0]!).buffer),
    ]).toEqual([1, -2, 3]);
    phone.socket.send(
      JSON.stringify({
        type: "live",
        payload: { type: "tool_result", call_id: "c1", output: "{}" },
      }),
    );
    await vi.waitFor(() =>
      expect(media.published).toEqual([
        { type: "tool_result", call_id: "c1", output: "{}" },
      ]),
    );
  });

  it("leaves the Room on stop", async () => {
    const test = await bridge();
    const phone = await test.open();
    phone.start({
      voice_session_id: id,
      credential: grant(id),
      purpose: "chat_dictation",
    });
    await phone.text("published");
    phone.socket.send(JSON.stringify({ type: "stop" }));
    await vi.waitFor(() => expect(phone.closed()?.code).toBe(1000));
    expect(test.media[0]!.closed).toBe(true);
    expect(test.server.bridge.sessionCount).toBe(0);
  });

  it("leaves the Room when a dropped phone does not return in time", async () => {
    const test = await bridge({ holdMs: 50 });
    const phone = await test.open();
    phone.start({
      voice_session_id: id,
      credential: grant(id),
      purpose: "chat_dictation",
    });
    await phone.text("published");
    phone.socket.terminate();
    await vi.waitFor(() => expect(test.media[0]!.closed).toBe(true));
    expect(test.server.bridge.sessionCount).toBe(0);
  });

  it("serves a bounded number of sessions", async () => {
    const test = await bridge({ maxSessions: 1 });
    const first = await test.open();
    first.start({
      voice_session_id: id,
      credential: grant(id),
      purpose: "chat_dictation",
    });
    await first.text("published");
    const second = await test.open();
    second.start({
      voice_session_id: "voice_session_2",
      credential: grant("voice_session_2"),
      purpose: "chat_dictation",
    });
    expect((await second.text("error")).code).toBe("TOO_MANY_SESSIONS");
  });

  it("refuses a start without resume_from from a different phone or purpose without closing the active session", async () => {
    const test = await bridge();
    const owner = await test.open("phone_owner");
    owner.start({
      voice_session_id: id,
      credential: grant(id),
      purpose: "chat_dictation",
    });
    await owner.text("published");

    const intruder = await test.open("phone_other");
    intruder.start({
      voice_session_id: id,
      credential: grant(id),
      purpose: "chat_dictation",
    });
    expect((await intruder.text("error")).code).toBe("SESSION_MISMATCH");

    const wrongPurpose = await test.open("phone_owner");
    wrongPurpose.start({
      voice_session_id: id,
      credential: grant(id),
      purpose: "chat_live",
    });
    expect((await wrongPurpose.text("error")).code).toBe("SESSION_MISMATCH");

    expect(test.media).toHaveLength(1);
    expect(test.media[0]!.closed).toBe(false);
    expect(owner.closed()).toBeUndefined();
  });

  it("enforces grant-bound phone_id and purpose on initial start", async () => {
    const test = await bridge();
    const wrongPhone = await test.open("phone_b");
    wrongPhone.start({
      voice_session_id: id,
      credential: grant(id, 1, {
        phoneId: "phone_a",
        purpose: "chat_dictation",
      }),
      purpose: "chat_dictation",
    });
    expect((await wrongPhone.text("error")).code).toBe("SESSION_MISMATCH");

    const wrongPurpose = await test.open("phone_a");
    wrongPurpose.start({
      voice_session_id: id,
      credential: grant(id, 1, {
        phoneId: "phone_a",
        purpose: "chat_dictation",
      }),
      purpose: "chat_live",
    });
    expect((await wrongPurpose.text("error")).code).toBe("SESSION_MISMATCH");
    expect(test.server.bridge.sessionCount).toBe(0);
  });

  it("serializes concurrent reconnect replacements so bridge.close leaves no orphaned media", async () => {
    const test = await bridge();
    const first = await test.open("phone_1");
    first.start({
      voice_session_id: id,
      credential: grant(id, 1),
      purpose: "chat_dictation",
    });
    await first.text("published");

    let releaseFirstClose!: () => void;
    const firstMedia = test.media[0]!;
    const origClose = firstMedia.close.bind(firstMedia);
    firstMedia.close = async () => {
      await new Promise<void>((resolve) => {
        releaseFirstClose = resolve;
      });
      await origClose();
    };

    const second = await test.open("phone_1");
    const third = await test.open("phone_1");
    second.start({
      voice_session_id: id,
      credential: grant(id, 2),
      purpose: "chat_dictation",
    });
    third.start({
      voice_session_id: id,
      credential: grant(id, 3),
      purpose: "chat_dictation",
    });

    await vi.waitFor(() => expect(releaseFirstClose).toBeDefined());
    releaseFirstClose();
    await third.text("published");
    await test.server.close();
    expect(test.media.every((entry) => entry.closed)).toBe(true);
    expect(test.server.bridge.sessionCount).toBe(0);
  });

  it("blocks DNS rebinding Host headers, browser Origin headers, malformed upgrade URLs, and future nbf grants", async () => {
    const test = await bridge();

    // 1. HTTP health rejects non-loopback Host and any Origin header with 403.
    const rawHealth = (headers: Record<string, string>) =>
      new Promise<number>((resolve, reject) => {
        const req = httpRequest(
          {
            host: "127.0.0.1",
            port: test.server.port,
            method: "GET",
            path: "/",
            headers,
          },
          (res) => {
            res.resume();
            resolve(res.statusCode ?? 0);
          },
        );
        req.on("error", reject);
        req.end();
      });
    expect(await rawHealth({ host: `127.0.0.1:${test.server.port}` })).toBe(
      200,
    );
    expect(await rawHealth({ host: `evil.example:${test.server.port}` })).toBe(
      403,
    );
    expect(
      await rawHealth({
        host: `127.0.0.1:${test.server.port}`,
        origin: "https://evil.example",
      }),
    ).toBe(403);

    // 2. WebSocket upgrade rejects non-loopback Host, browser Origin, and protocol-relative URL without crashing.
    const rawUpgrade = (requestLine: string, extraHeaders: string) =>
      new Promise<string>((resolve, reject) => {
        const socket = createConnection(test.server.port, "127.0.0.1", () => {
          socket.write(
            `${requestLine}\r\n` +
              `Connection: Upgrade\r\n` +
              `Upgrade: websocket\r\n` +
              `Sec-WebSocket-Version: 13\r\n` +
              `Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n` +
              `Authorization: Bearer ${token}\r\n` +
              `X-Linger-Phone-Id: phone_1\r\n` +
              `${extraHeaders}\r\n`,
          );
        });
        let data = "";
        socket.on("data", (chunk) => {
          data += chunk.toString("utf8");
        });
        socket.on("end", () => resolve(data));
        socket.on("error", reject);
      });

    const badHostUpgrade = await rawUpgrade(
      "GET /v1/voice-bridge HTTP/1.1",
      `Host: evil.example:${test.server.port}\r\n`,
    );
    expect(badHostUpgrade).toContain("HTTP/1.1 403 Forbidden");

    const originUpgrade = await rawUpgrade(
      "GET /v1/voice-bridge HTTP/1.1",
      `Host: 127.0.0.1:${test.server.port}\r\nOrigin: http://127.0.0.1:3000\r\n`,
    );
    expect(originUpgrade).toContain("HTTP/1.1 403 Forbidden");

    const protoRelUpgrade = await rawUpgrade(
      "GET //evil.example/v1/voice-bridge HTTP/1.1",
      `Host: 127.0.0.1:${test.server.port}\r\n`,
    );
    expect(protoRelUpgrade).toContain("HTTP/1.1 400 Bad Request");

    // 3. Future nbf grant and non-base64url malleable JWT signature are rejected.
    const futureSocket = await test.open("phone_1");
    futureSocket.start({
      voice_session_id: id,
      credential: grant(id, 1, { notBeforeOffsetSeconds: 600 }),
      purpose: "chat_dictation",
    });
    expect((await futureSocket.text("error")).code).toBe("CREDENTIAL_INVALID");

    const malleableSocket = await test.open("phone_1");
    malleableSocket.start({
      voice_session_id: id,
      credential: `${grant(id, 1)}=`,
      purpose: "chat_dictation",
    });
    expect((await malleableSocket.text("error")).code).toBe(
      "CREDENTIAL_INVALID",
    );

    // 4. LiveKit connect errors redact JWT credential and API secret from structured logs.
    const livekitCredential = grant(id, 1);
    test.connect.mockRejectedValueOnce(
      new Error(
        `LiveKit failed with Bearer ${livekitCredential} and secret ${apiSecret}`,
      ),
    );
    const failSocket = await test.open("phone_1");
    failSocket.start({
      voice_session_id: id,
      credential: livekitCredential,
      purpose: "chat_dictation",
    });
    expect((await failSocket.text("error")).code).toBe("CONNECT_FAILED");
    const serializedLogs = JSON.stringify(test.logged);
    expect(serializedLogs).not.toContain(livekitCredential);
    expect(serializedLogs).not.toContain(apiSecret);

    // 5. Empty bridge token is refused on startup.
    await expect(
      startBridgeServer({
        port: 0,
        token: "   ",
        livekitUrl,
        livekitApiKey: apiKey,
        livekitApiSecret: apiSecret,
        connect: test.connect,
        logger: {
          log: () => undefined,
          child() {
            return this;
          },
        },
      }),
    ).rejects.toThrow("VOICE_BRIDGE_TOKEN is required");
  });

  it("terminates only the offending socket on oversized (>64 KiB) WebSocket frames without disrupting other sessions", async () => {
    const uncaught: unknown[] = [];
    const onUncaught = (error: unknown) => {
      uncaught.push(error);
    };
    process.on("uncaughtException", onUncaught);
    try {
      const test = await bridge({ holdMs: 50 });
      const healthyId = "voice_session_healthy";
      const badId = "voice_session_bad";

      const healthy = await test.open("phone_healthy");
      healthy.start({
        voice_session_id: healthyId,
        credential: grant(healthyId),
        purpose: "chat_dictation",
      });
      await healthy.text("published");
      healthy.socket.send(frame(0));
      await vi.waitFor(() => expect(healthy.lastAck()).toBe(0));

      // 1. An attached session socket sending an oversized frame (>64 KiB)
      // must be terminated cleanly without crashing the shared process.
      const offending = await test.open("phone_bad");
      offending.socket.on("error", () => undefined);
      offending.start({
        voice_session_id: badId,
        credential: grant(badId),
        purpose: "chat_dictation",
      });
      await offending.text("published");
      offending.socket.send(Buffer.alloc(65 * 1024));
      await vi.waitFor(() => expect(offending.closed()).toBeDefined());

      // 2. A pending socket (before `start`) sending an oversized frame must
      // also be terminated cleanly.
      const pendingOffending = await test.open("phone_pending");
      pendingOffending.socket.on("error", () => undefined);
      pendingOffending.socket.send(Buffer.alloc(65 * 1024));
      await vi.waitFor(() => expect(pendingOffending.closed()).toBeDefined());

      // 3. A malformed WS frame (RSV1=1 with perMessageDeflate disabled)
      // pipelined right behind the HTTP upgrade headers must also be caught.
      await new Promise<void>((resolve, reject) => {
        const raw = createConnection(test.server.port, "127.0.0.1", () => {
          const upgradeReq = Buffer.from(
            "GET /v1/voice-bridge HTTP/1.1\r\n" +
              `Host: 127.0.0.1:${test.server.port}\r\n` +
              "Connection: Upgrade\r\n" +
              "Upgrade: websocket\r\n" +
              "Sec-WebSocket-Version: 13\r\n" +
              "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n" +
              `Authorization: Bearer ${token}\r\n` +
              "X-Linger-Phone-Id: phone_pipelined\r\n\r\n",
            "utf8",
          );
          // FIN=1, RSV1=1, opcode=text, MASK=1, payload len=0, mask key=0.
          const badFrame = Buffer.from([0xc1, 0x80, 0x00, 0x00, 0x00, 0x00]);
          raw.write(Buffer.concat([upgradeReq, badFrame]));
        });
        raw.resume();
        raw.on("error", () => resolve());
        raw.on("close", () => resolve());
        raw.setTimeout(2_000, () => {
          raw.destroy();
          reject(new Error("pipelined malformed frame socket did not close"));
        });
      });

      // The offending session expires after holdMs while the healthy session
      // continues streaming uninterrupted.
      await vi.waitFor(() => expect(test.server.bridge.sessionCount).toBe(1));
      expect(healthy.closed()).toBeUndefined();
      healthy.socket.send(frame(1));
      await vi.waitFor(() => expect(healthy.lastAck()).toBe(1));
      expect(test.media[0]!.sequences()).toEqual([0, 1]);

      const serializedLogs = JSON.stringify(test.logged);
      expect(serializedLogs).toContain("voice_bridge.socket_error");
      expect(serializedLogs).toContain("WS_ERR_UNSUPPORTED_MESSAGE_LENGTH");
      expect(serializedLogs).toContain("WS_ERR_UNEXPECTED_RSV_1");
      expect(uncaught).toEqual([]);
    } finally {
      process.off("uncaughtException", onUncaught);
    }
  });

  it("does not trigger unhandledRejection when a resume_from generation replacement fails connect during capture", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      const test = await bridge();
      const healthyId = "voice_session_healthy";

      const healthy = await test.open("phone_healthy");
      healthy.start({
        voice_session_id: healthyId,
        credential: grant(healthyId),
        purpose: "chat_dictation",
      });
      await healthy.text("published");
      healthy.socket.send(frame(0));
      await vi.waitFor(() => expect(healthy.lastAck()).toBe(0));

      const first = await test.open("phone_1");
      first.start({
        voice_session_id: id,
        credential: grant(id, 1),
        purpose: "chat_dictation",
      });
      await first.text("published");

      const firstMedia = test.media[1]!;
      let resolveCaptureEntered!: () => void;
      const captureEntered = new Promise<void>((resolve) => {
        resolveCaptureEntered = resolve;
      });
      let rejectInFlightCapture: ((error: Error) => void) | undefined;
      firstMedia.capture = async () => {
        resolveCaptureEntered();
        await new Promise<void>((_resolve, reject) => {
          rejectInFlightCapture = reject;
        });
      };
      const origClose = firstMedia.close.bind(firstMedia);
      firstMedia.close = async () => {
        await origClose();
        rejectInFlightCapture?.(new Error("audio source closed"));
      };

      first.socket.send(frame(0));
      await captureEntered;

      test.connect.mockImplementationOnce(async () => {
        await new Promise((resolve) => setTimeout(resolve, 30));
        throw new Error(
          `replacement livekit connect failed with secret ${apiSecret}`,
        );
      });

      const second = await test.open("phone_1");
      second.start({
        voice_session_id: id,
        credential: grant(id, 2),
        purpose: "chat_dictation",
        resume_from: 0,
      });

      expect((await second.text("error")).code).toBe("CONNECT_FAILED");
      await vi.waitFor(() => expect(second.closed()?.code).toBe(4000));
      await vi.waitFor(() => expect(firstMedia.closed).toBe(true));
      await vi.waitFor(() => expect(test.server.bridge.sessionCount).toBe(1));
      await new Promise((resolve) => setTimeout(resolve, 50));

      expect(unhandled).toEqual([]);
      expect(JSON.stringify(test.logged)).not.toContain(apiSecret);

      healthy.socket.send(frame(1));
      await vi.waitFor(() => expect(healthy.lastAck()).toBe(1));
      expect(test.media[0]!.sequences()).toEqual([0, 1]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("catches unexpected #play() rejections, closes only that session with ROOM_CLOSED, and keeps other sessions alive", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      const test = await bridge({ ackIntervalMs: 1_000 });
      const healthyId = "voice_session_healthy";
      const faultyId = "voice_session_faulty";

      const healthy = await test.open("phone_healthy");
      healthy.start({
        voice_session_id: healthyId,
        credential: grant(healthyId),
        purpose: "chat_dictation",
      });
      await healthy.text("published");

      const faulty = await test.open("phone_faulty");
      faulty.start({
        voice_session_id: faultyId,
        credential: grant(faultyId),
        purpose: "chat_dictation",
      });
      await faulty.text("published");

      const faultyMedia = test.media[1]!;
      Object.defineProperty(faultyMedia, "queuedMs", {
        get() {
          throw new Error(`native audio source disposed ${apiSecret}`);
        },
      });

      faulty.socket.send(frame(0));
      expect((await faulty.text("error")).code).toBe("ROOM_CLOSED");
      await vi.waitFor(() => expect(faulty.closed()?.code).toBe(1000));
      await vi.waitFor(() => expect(faultyMedia.closed).toBe(true));
      await vi.waitFor(() => expect(test.server.bridge.sessionCount).toBe(1));
      await new Promise((resolve) => setTimeout(resolve, 40));

      expect(unhandled).toEqual([]);
      const serializedLogs = JSON.stringify(test.logged);
      expect(serializedLogs).toContain("voice_bridge.play_failed");
      expect(serializedLogs).not.toContain(apiSecret);

      healthy.socket.send(frame(0));
      await vi.waitFor(() => expect(healthy.lastAck()).toBe(0));
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("passes error callbacks to socket.send() for both text and binary frames and terminates on write error", async () => {
    class MockWebSocket extends EventEmitter {
      readyState: number = WebSocket.OPEN;
      bufferedAmount = 0;
      terminated = false;
      sendCallbacksProvided = 0;
      failNextSend?: Error;

      send(
        _data: unknown,
        optionsOrCb?: unknown,
        maybeCb?: (error?: Error) => void,
      ) {
        const cb = typeof optionsOrCb === "function" ? optionsOrCb : maybeCb;
        if (typeof cb === "function") this.sendCallbacksProvided += 1;
        const failure = this.failNextSend;
        this.failNextSend = undefined;
        if (typeof cb === "function") {
          queueMicrotask(() => cb(failure));
        }
      }

      pause() {
        return this;
      }

      resume() {
        return this;
      }

      close() {
        if (this.readyState === WebSocket.CLOSED) return;
        this.readyState = WebSocket.CLOSED;
        this.emit("close", 1000, Buffer.alloc(0));
      }

      terminate() {
        this.terminated = true;
        if (this.readyState === WebSocket.CLOSED) return;
        this.readyState = WebSocket.CLOSED;
        this.emit("close", 1006, Buffer.alloc(0));
      }
    }

    const media: FakeMedia[] = [];
    const logged: unknown[] = [];
    const voiceBridge = new VoiceBridge({
      livekitUrl,
      livekitApiKey: apiKey,
      livekitApiSecret: apiSecret,
      connect: async (input) => {
        const created = new FakeMedia(input.handlers, input, media.length);
        media.push(created);
        return created;
      },
      logger: {
        log: (...entry: unknown[]) => logged.push(entry),
        child() {
          return this;
        },
      },
      limits: { holdMs: 50, ackIntervalMs: 1_000 },
    });

    try {
      // 1. Binary downlink replyAudio send failure terminates socket and logs safely.
      const binarySocket = new MockWebSocket();
      voiceBridge.accept(binarySocket as unknown as WebSocket, "phone_bin");
      expect(binarySocket.listenerCount("error")).toBeGreaterThan(0);
      binarySocket.emit(
        "message",
        Buffer.from(
          JSON.stringify({
            type: "start",
            sample_rate: 24_000,
            voice_session_id: "vs_bin",
            credential: grant("vs_bin"),
            purpose: "chat_live",
          }),
        ),
        false,
      );
      await vi.waitFor(() => expect(media).toHaveLength(1));
      await vi.waitFor(() =>
        expect(binarySocket.sendCallbacksProvided).toBeGreaterThan(0),
      );

      binarySocket.failNextSend = new Error(`write EPIPE ${apiSecret}`);
      media[0]!.handlers.replyAudio(new Int16Array([1, -2, 3]));
      await vi.waitFor(() => expect(binarySocket.terminated).toBe(true));

      // 2. Text downlink liveEvent send failure terminates socket and logs safely.
      const textSocket = new MockWebSocket();
      voiceBridge.accept(textSocket as unknown as WebSocket, "phone_txt");
      textSocket.emit(
        "message",
        Buffer.from(
          JSON.stringify({
            type: "start",
            sample_rate: 24_000,
            voice_session_id: "vs_txt",
            credential: grant("vs_txt"),
            purpose: "chat_live",
          }),
        ),
        false,
      );
      await vi.waitFor(() => expect(media).toHaveLength(2));
      await vi.waitFor(() =>
        expect(textSocket.sendCallbacksProvided).toBeGreaterThan(0),
      );

      textSocket.failNextSend = new Error("write ECONNRESET");
      media[1]!.handlers.liveEvent({ type: "user_partial", text: "ok" });
      await vi.waitFor(() => expect(textSocket.terminated).toBe(true));

      const serializedLogs = JSON.stringify(logged);
      expect(serializedLogs).toContain("voice_bridge.socket_send_failed");
      expect(serializedLogs).not.toContain(apiSecret);
    } finally {
      await voiceBridge.close();
    }
  });
});

describe("connectLiveKitMedia", () => {
  function createMockLiveKitEnv(options?: {
    onPublishTrack?: (room: EventEmitter) => Promise<{ sid?: string }>;
  }) {
    const roomEmitter = new EventEmitter();
    const disconnect = vi.fn(async () => undefined);
    const unpublishTrack = vi.fn(async () => undefined);
    const publishTrack = vi.fn(
      async () =>
        (await options?.onPublishTrack?.(roomEmitter)) ?? { sid: "TR_LOCAL_1" },
    );
    const publishData = vi.fn(async () => undefined);
    const room = Object.assign(roomEmitter, {
      connect: vi.fn(async () => undefined),
      disconnect,
      remoteParticipants: new Map(),
      localParticipant: {
        publishTrack,
        unpublishTrack,
        publishData,
      },
    });
    const sourceClose = vi.fn(async () => undefined);
    const audioSource = {
      queuedDuration: 0,
      captureFrame: vi.fn(async () => undefined),
      close: sourceClose,
    };
    const localTrackClose = vi.fn(async () => undefined);
    const localTrack = {
      close: localTrackClose,
    };

    return {
      room,
      audioSource,
      localTrack,
      disconnect,
      unpublishTrack,
      sourceClose,
      localTrackClose,
    };
  }

  it("cancels locked reply AudioStream readers and closes track audio streams on media.close()", async () => {
    const env = createMockLiveKitEnv();
    let streamController!: ReadableStreamDefaultController<AudioFrame>;
    let underlyingCancelCalls = 0;
    let streamCount = 0;
    let createdStream: ReadableStream<AudioFrame> | undefined;
    const remoteTrack = {
      closeAudioStreams: vi.fn(),
    };

    const replyChunks: Int16Array[] = [];
    const media = await connectLiveKitMedia(
      {
        url: livekitUrl,
        credential: "jwt-token",
        voiceSessionId: "vs_live_1",
        purpose: "chat_live",
        handlers: {
          replyAudio: (samples) => replyChunks.push(samples),
          liveEvent: () => undefined,
          disconnected: () => undefined,
        },
      },
      {
        createRoom: () => env.room as unknown as Room,
        createAudioSource: () => env.audioSource as unknown as AudioSource,
        createLocalAudioTrack: () =>
          env.localTrack as unknown as LocalAudioTrack,
        isRemoteAudioTrack: (track): track is RemoteAudioTrack =>
          track === remoteTrack,
        createAudioStream: () => {
          streamCount += 1;
          createdStream = new ReadableStream<AudioFrame>({
            start(controller) {
              streamController = controller;
            },
            cancel() {
              underlyingCancelCalls += 1;
            },
          });
          return createdStream;
        },
      },
    );

    env.room.emit(
      RoomEvent.TrackSubscribed,
      remoteTrack,
      { name: "linger-live-reply" },
      { identity: "runtime-agent" },
    );
    expect(streamCount).toBe(1);
    expect(createdStream?.locked).toBe(true);

    streamController.enqueue({
      data: new Int16Array([10, -10, 20]),
    } as AudioFrame);
    await vi.waitFor(() => expect(replyChunks).toHaveLength(1));
    expect(Array.from(replyChunks[0]!)).toEqual([10, -10, 20]);

    await media.close();

    expect(underlyingCancelCalls).toBe(1);
    expect(createdStream?.locked).toBe(false);
    expect(remoteTrack.closeAudioStreams).toHaveBeenCalledTimes(1);
    expect(env.unpublishTrack).toHaveBeenCalledWith("TR_LOCAL_1");
    expect(env.localTrackClose).toHaveBeenCalledTimes(1);
    expect(env.sourceClose).toHaveBeenCalledTimes(1);
    expect(env.disconnect).toHaveBeenCalledTimes(1);

    // Late TrackSubscribed after close must not construct another AudioStream.
    env.room.emit(
      RoomEvent.TrackSubscribed,
      remoteTrack,
      { name: "linger-live-reply" },
      { identity: "runtime-agent" },
    );
    expect(streamCount).toBe(1);
  });

  it("cleans up reply stream readers and track audio streams when connection setup fails", async () => {
    let underlyingCancelCalls = 0;
    const remoteTrack = {
      closeAudioStreams: vi.fn(),
    };
    const env = createMockLiveKitEnv({
      onPublishTrack: async (room) => {
        room.emit(
          RoomEvent.TrackSubscribed,
          remoteTrack,
          { name: "linger-live-reply" },
          { identity: "runtime-agent" },
        );
        throw new Error("publish track failed");
      },
    });

    await expect(
      connectLiveKitMedia(
        {
          url: livekitUrl,
          credential: "jwt-token",
          voiceSessionId: "vs_live_fail",
          purpose: "chat_live",
          handlers: {
            replyAudio: () => undefined,
            liveEvent: () => undefined,
            disconnected: () => undefined,
          },
        },
        {
          createRoom: () => env.room as unknown as Room,
          createAudioSource: () => env.audioSource as unknown as AudioSource,
          createLocalAudioTrack: () =>
            env.localTrack as unknown as LocalAudioTrack,
          isRemoteAudioTrack: (track): track is RemoteAudioTrack =>
            track === remoteTrack,
          createAudioStream: () =>
            new ReadableStream<AudioFrame>({
              cancel() {
                underlyingCancelCalls += 1;
              },
            }),
        },
      ),
    ).rejects.toThrow("publish track failed");

    expect(underlyingCancelCalls).toBe(1);
    expect(remoteTrack.closeAudioStreams).toHaveBeenCalledTimes(1);
    expect(env.localTrackClose).toHaveBeenCalledTimes(1);
    expect(env.sourceClose).toHaveBeenCalledTimes(1);
    expect(env.disconnect).toHaveBeenCalledTimes(1);
  });
});
