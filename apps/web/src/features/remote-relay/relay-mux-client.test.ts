import { getEventListeners } from "node:events";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it, onTestFinished, vi } from "vitest";

import {
  bytesToHex,
  encodeKey,
  generateKeyPair,
  hexToBytes,
  hostIdOf,
  type NoiseCipherState,
  NoiseXKResponder,
  type X25519KeyPair,
} from "./noise-xk";
import { formatPairUri, parsePairUri } from "./pair-uri";
import {
  type BinaryWebSocket,
  buildConnectUrl,
  CONTROL_STREAM_ID,
  decodeFrame,
  decodeWindowIncrement,
  encodeFrame,
  FRAME_TYPES,
  MAX_CONTROL_BYTES,
  MAX_FRAME_PAYLOAD,
  MAX_MESSAGE_BYTES,
  MAX_OPEN_STREAMS,
  type MuxFrame,
  RELAY_CLOSE_CODES,
  RelayHttpError,
  RelayMuxClient,
  RelayRefusedError,
  RelaySessionClosedError,
  type RelaySseEvent,
  RelayStreamResetError,
  type RequestHead,
  selectRouteCandidates,
  SESSION_CLOSE_CODES,
  type WelcomePayload,
} from "./relay-mux-client";

interface VectorsFile {
  phone_to_computer: { plaintext_hex: string }[];
  computer_to_phone: { plaintext_hex: string }[];
  protocol_constants: {
    max_message_bytes: number;
    max_control_bytes: number;
    relay_close_codes: {
      host_offline: number;
      host_silent: number;
      too_large: number;
      rate_limited: number;
    };
    session_close_codes: {
      normal: number;
      protocol: number;
      refused: number;
      idle: number;
    };
    frame_types: {
      request: number;
      data: number;
      end: number;
      response: number;
      reset: number;
      socket: number;
      text: number;
      control: number;
      window: number;
    };
  };
}

const vectorsPath = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../../../contracts/mobile-session/vectors.json",
);
const vectors = JSON.parse(readFileSync(vectorsPath, "utf8")) as VectorsFile;

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8");

interface MockServerContext {
  sendFrame: (
    kind: (typeof FRAME_TYPES)[keyof typeof FRAME_TYPES],
    streamId: number,
    payload?: Uint8Array,
  ) => void;
  close: (code?: number, reason?: string) => void;
  receivedHello: () => Record<string, unknown> | null;
  receivedPings: () => number;
  receivedFrames: () => MuxFrame[];
  dialedUrls: () => string[];
}

function createMockNoiseServer(options: {
  hostKeyPair: X25519KeyPair;
  welcome?: WelcomePayload;
  onRequest?: (
    req: { streamId: number; head: RequestHead; body: Uint8Array },
    ctx: MockServerContext,
  ) => void;
  failUrls?: ReadonlySet<string>;
}) {
  const dialedUrls: string[] = [];
  let lastHello: Record<string, unknown> | null = null;
  let pingCount = 0;
  const receivedFrames: MuxFrame[] = [];
  let activeCtx: MockServerContext | null = null;

  const webSocketFactory = (url: string): BinaryWebSocket => {
    dialedUrls.push(url);

    let readyState = 0;
    const responder = new NoiseXKResponder({
      staticKeyPair: options.hostKeyPair,
    });
    let step: 0 | 1 | 2 = 0;
    let serverRecv: NoiseCipherState | null = null;
    let serverSend: NoiseCipherState | null = null;
    const streamHeads = new Map<number, RequestHead>();
    const streamBodies = new Map<number, Uint8Array[]>();

    const socket: BinaryWebSocket = {
      binaryType: "arraybuffer",
      get readyState() {
        return readyState;
      },
      onopen: null,
      onmessage: null,
      onerror: null,
      onclose: null,
      send(data: ArrayBuffer | ArrayBufferView) {
        const bytes =
          data instanceof Uint8Array
            ? data.slice()
            : data instanceof ArrayBuffer
              ? new Uint8Array(data)
              : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);

        if (step === 0) {
          responder.readFirst(bytes);
          const second = responder.writeSecond();
          step = 1;
          queueMicrotask(() => {
            socket.onmessage?.({ data: second } as MessageEvent);
          });
          return;
        }

        if (step === 1) {
          const third = responder.readThird(bytes);
          lastHello = JSON.parse(decoder.decode(third.payload)) as Record<
            string,
            unknown
          >;
          serverRecv = third.recv;
          serverSend = third.send;
          step = 2;

          const welcomePayload: WelcomePayload = options.welcome ?? {
            type: "welcome",
            phone_id: "phone_browser_1",
            name: "Studio Mac",
            lan: ["ws://192.168.1.20:7787"],
            relays: [
              {
                id: "relay-1",
                url: "wss://relay.lingerx.example",
                label: "Cloud Relay",
              },
            ],
          };
          const encryptedWelcome = serverSend.encryptWithAd(
            new Uint8Array(0),
            encoder.encode(JSON.stringify(welcomePayload)),
          );
          queueMicrotask(() => {
            socket.onmessage?.({ data: encryptedWelcome } as MessageEvent);
          });
          return;
        }

        if (!serverRecv || !serverSend || !activeCtx) return;
        const plain = serverRecv.decryptWithAd(new Uint8Array(0), bytes);
        const frame = decodeFrame(plain);
        receivedFrames.push(frame);

        if (frame.streamId === CONTROL_STREAM_ID) {
          const msg = JSON.parse(decoder.decode(frame.payload)) as {
            type?: string;
          };
          if (msg.type === "ping") {
            pingCount += 1;
            activeCtx.sendFrame(
              FRAME_TYPES.CONTROL,
              CONTROL_STREAM_ID,
              encoder.encode(JSON.stringify({ type: "pong" })),
            );
          }
          return;
        }

        if (frame.kind === FRAME_TYPES.REQUEST) {
          const head = JSON.parse(decoder.decode(frame.payload)) as RequestHead;
          streamHeads.set(frame.streamId, head);
          streamBodies.set(frame.streamId, []);
        } else if (frame.kind === FRAME_TYPES.DATA) {
          streamBodies.get(frame.streamId)?.push(frame.payload.slice());
          const windowBuf = new Uint8Array(4);
          new DataView(windowBuf.buffer).setUint32(
            0,
            frame.payload.length,
            false,
          );
          activeCtx.sendFrame(FRAME_TYPES.WINDOW, frame.streamId, windowBuf);
        } else if (frame.kind === FRAME_TYPES.END) {
          const head = streamHeads.get(frame.streamId);
          const chunks = streamBodies.get(frame.streamId) ?? [];
          streamHeads.delete(frame.streamId);
          streamBodies.delete(frame.streamId);
          if (head && options.onRequest) {
            const total = chunks.reduce((sum, c) => sum + c.length, 0);
            const body = new Uint8Array(total);
            let offset = 0;
            for (const c of chunks) {
              body.set(c, offset);
              offset += c.length;
            }
            options.onRequest(
              { streamId: frame.streamId, head, body },
              activeCtx,
            );
          }
        }
      },
      close(code = 1000, reason = "") {
        if (readyState === 3) return;
        readyState = 3;
        queueMicrotask(() => {
          socket.onclose?.({ code, reason } as CloseEvent);
        });
      },
    };

    const ctx: MockServerContext = {
      sendFrame(kind, streamId, payload = new Uint8Array(0)) {
        if (!serverSend || readyState === 3) return;
        const encoded = encodeFrame(kind, streamId, payload);
        const cipher = serverSend.encryptWithAd(new Uint8Array(0), encoded);
        queueMicrotask(() => {
          socket.onmessage?.({ data: cipher } as MessageEvent);
        });
      },
      close(code = 1000, reason = "") {
        socket.close(code, reason);
      },
      receivedHello: () => lastHello,
      receivedPings: () => pingCount,
      receivedFrames: () => receivedFrames,
      dialedUrls: () => dialedUrls,
    };
    activeCtx = ctx;

    queueMicrotask(() => {
      if (options.failUrls?.has(url)) {
        readyState = 3;
        socket.onerror?.(new Event("error"));
        return;
      }
      readyState = 1;
      socket.onopen?.(new Event("open"));
    });

    return socket;
  };

  return {
    webSocketFactory,
    getContext: () => activeCtx,
    dialedUrls: () => dialedUrls,
  };
}

describe("protocol constants and frame codec parity", () => {
  it("matches contracts/mobile-session/vectors.json constants and wire frames", () => {
    const c = vectors.protocol_constants;
    expect(MAX_MESSAGE_BYTES).toBe(c.max_message_bytes);
    expect(MAX_CONTROL_BYTES).toBe(c.max_control_bytes);
    expect(RELAY_CLOSE_CODES.HOST_OFFLINE).toBe(
      c.relay_close_codes.host_offline,
    );
    expect(RELAY_CLOSE_CODES.HOST_SILENT).toBe(c.relay_close_codes.host_silent);
    expect(RELAY_CLOSE_CODES.TOO_LARGE).toBe(c.relay_close_codes.too_large);
    expect(RELAY_CLOSE_CODES.RATE_LIMITED).toBe(
      c.relay_close_codes.rate_limited,
    );
    expect(SESSION_CLOSE_CODES.NORMAL).toBe(c.session_close_codes.normal);
    expect(SESSION_CLOSE_CODES.PROTOCOL).toBe(c.session_close_codes.protocol);
    expect(SESSION_CLOSE_CODES.REFUSED).toBe(c.session_close_codes.refused);
    expect(SESSION_CLOSE_CODES.IDLE).toBe(c.session_close_codes.idle);
    expect(FRAME_TYPES.REQUEST).toBe(c.frame_types.request);
    expect(FRAME_TYPES.DATA).toBe(c.frame_types.data);
    expect(FRAME_TYPES.END).toBe(c.frame_types.end);
    expect(FRAME_TYPES.RESPONSE).toBe(c.frame_types.response);
    expect(FRAME_TYPES.RESET).toBe(c.frame_types.reset);
    expect(FRAME_TYPES.SOCKET).toBe(c.frame_types.socket);
    expect(FRAME_TYPES.TEXT).toBe(c.frame_types.text);
    expect(FRAME_TYPES.CONTROL).toBe(c.frame_types.control);
    expect(FRAME_TYPES.WINDOW).toBe(c.frame_types.window);

    const requestFrame = encodeFrame(
      FRAME_TYPES.REQUEST,
      1,
      encoder.encode('{"method":"GET","path":"/v0/me","headers":{}}'),
    );
    expect(bytesToHex(requestFrame)).toBe(
      vectors.phone_to_computer[0]!.plaintext_hex,
    );
    const decodedReq = decodeFrame(requestFrame);
    expect(decodedReq.kind).toBe(FRAME_TYPES.REQUEST);
    expect(decodedReq.streamId).toBe(1);

    const endFrame = encodeFrame(FRAME_TYPES.END, 1);
    expect(bytesToHex(endFrame)).toBe(
      vectors.phone_to_computer[1]!.plaintext_hex,
    );

    const respFrame = decodeFrame(
      hexToBytes(vectors.computer_to_phone[0]!.plaintext_hex),
    );
    expect(respFrame.kind).toBe(FRAME_TYPES.RESPONSE);
    expect(respFrame.streamId).toBe(1);
    expect(decoder.decode(respFrame.payload)).toBe(
      '{"status":200,"headers":{}}',
    );

    const winBytes = new Uint8Array([0, 0, 0x80, 0]);
    expect(decodeWindowIncrement(winBytes)).toBe(32_768);
  });

  it("builds /v1/connect/{host_id} URLs and selects routes cleanly by protocol", async () => {
    const hostId = "d19bf3f082782c87b783fe7134698aef";
    expect(buildConnectUrl("https://relay.example.com/", hostId)).toBe(
      `wss://relay.example.com/v1/connect/${hostId}`,
    );
    expect(buildConnectUrl("http://192.168.1.20:7787", hostId)).toBe(
      `ws://192.168.1.20:7787/v1/connect/${hostId}`,
    );
    expect(
      buildConnectUrl(`wss://relay.example.com/v1/connect/${hostId}`, hostId),
    ).toBe(`wss://relay.example.com/v1/connect/${hostId}`);

    const host = generateKeyPair();
    const pairUri = parsePairUri(
      formatPairUri({
        hostKey: encodeKey(host.publicKey),
        invite: "inv_route_1",
        lan: ["ws://192.168.1.20:7787", "ws://100.64.2.9:7787"],
        relays: [
          { id: "r1", url: "wss://relay.lingerx.example", label: "Cloud" },
        ],
      }),
    );

    expect(
      selectRouteCandidates(pairUri, { pageProtocol: "http:" }).map(
        (c) => c.tier,
      ),
    ).toEqual(["lan", "tailscale", "relay"]);

    expect(
      selectRouteCandidates(pairUri, { pageProtocol: "https:" }).map(
        (c) => c.tier,
      ),
    ).toEqual(["relay"]);

    expect(
      selectRouteCandidates(pairUri, { routePreference: "relay" }).map(
        (c) => c.tier,
      ),
    ).toEqual(["relay"]);

    const vpnPairUri = parsePairUri(
      formatPairUri({
        hostKey: encodeKey(host.publicKey),
        invite: "inv_route_vpn",
        lan: ["ws://192.168.1.20:7787", "ws://100.64.2.9:7787"],
        vpn: ["ws://10.126.126.2:7787", "ws://10.200.0.2:7787"],
        relays: [
          { id: "r1", url: "wss://relay.lingerx.example", label: "Cloud" },
        ],
      }),
    );

    expect(
      selectRouteCandidates(vpnPairUri, { pageProtocol: "http:" }).map(
        (c) => c.tier,
      ),
    ).toEqual(["lan", "tailscale", "vpn", "vpn", "relay"]);

    expect(
      selectRouteCandidates(vpnPairUri, {
        pageProtocol: "http:",
        routePreference: "virtual_lan_only",
      }).map((c) => c.tier),
    ).toEqual(["tailscale", "vpn", "vpn"]);

    expect(
      selectRouteCandidates(vpnPairUri, {
        pageProtocol: "http:",
        routePreference: "skip_virtual_lan",
      }).map((c) => c.tier),
    ).toEqual(["lan", "relay"]);

    expect(
      selectRouteCandidates(vpnPairUri, {
        pageProtocol: "https:",
        routePreference: "skip_virtual_lan",
      }).map((c) => c.tier),
    ).toEqual(["relay"]);

    // routePreference="lan" excludes Tailscale and filters insecure ws:// on https pages.
    expect(
      selectRouteCandidates(vpnPairUri, {
        pageProtocol: "http:",
        routePreference: "lan",
      }).map((c) => c.tier),
    ).toEqual(["lan"]);
    expect(
      selectRouteCandidates(vpnPairUri, {
        pageProtocol: "https:",
        routePreference: "lan",
      }),
    ).toEqual([]);

    // routePreference="virtual_lan_only" also respects HTTPS mixed-content filtering.
    expect(
      selectRouteCandidates(vpnPairUri, {
        pageProtocol: "https:",
        routePreference: "virtual_lan_only",
      }),
    ).toEqual([]);

    const secureVpnPairUri = parsePairUri(
      formatPairUri({
        hostKey: encodeKey(host.publicKey),
        invite: "inv_route_vpn_wss",
        lan: ["ws://127.0.0.1:7787", "ws://192.168.1.20:7787"],
        vpn: ["wss://studio.easytier.local:7787", "ws://10.126.126.2:7787"],
      }),
    );
    expect(
      selectRouteCandidates(secureVpnPairUri, {
        pageProtocol: "https:",
        routePreference: "lan",
      }).map((c) => c.url),
    ).toEqual(["ws://127.0.0.1:7787"]);
    expect(
      selectRouteCandidates(secureVpnPairUri, {
        pageProtocol: "https:",
        routePreference: "virtual_lan_only",
      }).map((c) => c.url),
    ).toEqual(["wss://studio.easytier.local:7787"]);

    await expect(
      RelayMuxClient.connectWithPairUri({
        pairUri: vpnPairUri,
        routePreference: "virtual_lan_only",
        pageProtocol: "https:",
      }),
    ).rejects.toThrow(
      "No reachable relay, LAN, or virtual LAN endpoints available",
    );
  });

  it("connects end-to-end encrypted over a virtual LAN (vpn) route tier", async () => {
    const host = generateKeyPair();
    const server = createMockNoiseServer({
      hostKeyPair: host,
      welcome: {
        type: "welcome",
        phone_id: "phone_vpn_1",
        name: "EasyTier Mac",
        vpn: ["ws://10.126.126.2:39081"],
      },
    });
    const pairUri = parsePairUri(
      formatPairUri({
        hostKey: encodeKey(host.publicKey),
        invite: "inv_vpn_direct",
        vpn: ["ws://10.126.126.2:39081"],
      }),
    );

    const client = await RelayMuxClient.connectWithPairUri({
      pairUri,
      routePreference: "virtual_lan_only",
      pageProtocol: "http:",
      keepaliveIntervalMs: 0,
      webSocketFactory: server.webSocketFactory,
    });
    onTestFinished(() => client.disconnect());

    expect(client.routeTier).toBe("vpn");
    expect(client.endpointUrl).toBe("ws://10.126.126.2:39081");
    expect(client.welcome.vpn).toEqual(["ws://10.126.126.2:39081"]);
  });
});

describe("Relay SSE subscription lifecycle", () => {
  const sse = {
    status: 200,
    headers: { "Content-Type": ["text/event-stream; charset=utf-8"] },
  };
  const data = encoder.encode("data: first\n\n");
  const denied = encoder.encode(JSON.stringify({ code: "DENIED" }));

  async function connect() {
    const host = generateKeyPair();
    const server = createMockNoiseServer({ hostKeyPair: host });
    let socket!: BinaryWebSocket;
    const client = await RelayMuxClient.connect({
      endpointUrl: "wss://relay.lingerx.example",
      routeTier: "relay",
      hostPublicKey: host.publicKey,
      hello: { type: "pair", invite: "inv_sse", name: "Browser" },
      keepaliveIntervalMs: 0,
      webSocketFactory(url) {
        socket = server.webSocketFactory(url);
        return socket;
      },
    });
    onTestFinished(() => client.disconnect());
    const ctx = server.getContext()!;
    const open = (room = "room_1") => {
      const controller = new AbortController();
      const onEvent = vi.fn();
      const opening = client.openEventStream({
        path: `/v0/events?room=${room}%3A0`,
        signal: controller.signal,
        onEvent,
      });
      const id = ctx.receivedFrames().at(-1)?.streamId;
      return { controller, onEvent, opening, id: id! };
    };
    const respond = (id: number, head: unknown = sse) =>
      ctx.sendFrame(
        FRAME_TYPES.RESPONSE,
        id,
        encoder.encode(JSON.stringify(head)),
      );
    const resets = () =>
      ctx
        .receivedFrames()
        .filter((frame) => frame.kind === FRAME_TYPES.RESET)
        .map(({ streamId, payload }) => [
          streamId,
          JSON.parse(decoder.decode(payload)),
        ]);
    return { client, ctx, socket, open, respond, resets };
  }

  it.each(["before headers", "during handoff", "while active"])(
    "preserves RESET codes %s",
    async (phase) => {
      const { ctx, open, respond, resets } = await connect();
      const { opening, controller, id } = open();
      if (phase !== "before headers") respond(id);
      const result = phase === "while active" ? (await opening).done : opening;
      ctx.sendFrame(FRAME_TYPES.RESET, id, denied);
      await expect(result).rejects.toMatchObject({
        name: "RelayStreamResetError",
        code: "DENIED",
      });
      expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
      expect(resets()).toEqual([]);
    },
  );

  it.each(["before headers", "during handoff", "while active"])(
    "preserves socket closure %s",
    async (phase) => {
      const { ctx, open, respond, resets } = await connect();
      const { opening, controller, id } = open();
      if (phase !== "before headers") respond(id);
      const result = phase === "while active" ? (await opening).done : opening;
      ctx.close(4408, "idle");
      await expect(result).rejects.toMatchObject({
        name: "RelayCloseError",
        code: 4408,
        reason: "idle",
      });
      expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
      expect(resets()).toEqual([]);
    },
  );

  it("isolates handoff abort, first event, late frames and repeated close by Room", async () => {
    const { ctx, open, respond, resets } = await connect();
    const first = open();
    const second = open("room_2");
    respond(first.id);
    queueMicrotask(() => first.controller.abort());
    ctx.sendFrame(FRAME_TYPES.DATA, first.id, data);
    ctx.sendFrame(FRAME_TYPES.DATA, second.id, data);
    respond(second.id);
    ctx.sendFrame(FRAME_TYPES.DATA, second.id, data);
    await expect(first.opening).rejects.toThrow("Request aborted");
    expect(resets()).toEqual([[first.id, { code: "CANCELED" }]]);
    const sub = await second.opening;
    expect(sub.isEnded()).toBe(false);
    expect(first.onEvent).not.toHaveBeenCalled();
    expect(second.onEvent).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ data: "first" }),
    );
    sub.close();
    sub.close();
    expect(getEventListeners(second.controller.signal, "abort")).toHaveLength(
      0,
    );
    second.controller.abort();
    ctx.sendFrame(FRAME_TYPES.DATA, second.id, data);
    ctx.sendFrame(FRAME_TYPES.RESET, second.id, denied);
    await expect(sub.done).resolves.toBeUndefined();
    expect(sub.isEnded()).toBe(true);
    expect(second.onEvent).toHaveBeenCalledOnce();
    expect(resets()).toEqual([
      [first.id, { code: "CANCELED" }],
      [second.id, { code: "CANCELED" }],
    ]);
  });

  it("rejects done on active abort even if the caller observes it later", async () => {
    const { open, respond, resets } = await connect();
    const { opening, id, controller } = open();
    respond(id);
    const sub = await opening;
    controller.abort();
    sub.close();
    expect(sub.isEnded()).toBe(true);
    await expect(sub.done).rejects.toThrow("Request aborted");
    expect(resets()).toEqual([[id, { code: "CANCELED" }]]);
  });

  it.each([
    { head: { ...sse, status: 401 }, code: "HTTP_401" },
    {
      head: { status: 200, headers: { "Content-Type": ["text/plain"] } },
      code: "INVALID_EVENT_STREAM",
    },
    {
      head: {
        status: 200,
        headers: { "Content-Type": ["text/event-stream-x"] },
      },
      code: "INVALID_EVENT_STREAM",
    },
    { head: null, code: "INVALID_EVENT_STREAM" },
  ])(
    "blocks events and skips a redundant reset on $head followed by END",
    async ({ head, code }) => {
      const { ctx, open, respond, resets } = await connect();
      const { opening, controller, onEvent, id } = open();
      respond(id, head);
      ctx.sendFrame(FRAME_TYPES.DATA, id, data);
      ctx.sendFrame(FRAME_TYPES.END, id);
      await expect(opening).rejects.toMatchObject({
        name: "RelayHttpError",
        code,
      });
      expect(onEvent).not.toHaveBeenCalled();
      expect(resets()).toEqual([]);
      expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
    },
  );

  it("resets an invalid live response once and ignores its late frames", async () => {
    const { ctx, open, respond, resets } = await connect();
    const { opening, id, controller, onEvent } = open();
    respond(id, null);
    await expect(opening).rejects.toMatchObject({
      code: "INVALID_EVENT_STREAM",
    });
    controller.abort();
    ctx.sendFrame(FRAME_TYPES.DATA, id, data);
    await Promise.resolve();
    expect(onEvent).not.toHaveBeenCalled();
    expect(resets()).toEqual([[id, { code: "CANCELED" }]]);
  });

  it("rejects early END without dispatching data or dropping a valid final event", async () => {
    const { ctx, open, respond, resets } = await connect();
    const early = open();
    ctx.sendFrame(FRAME_TYPES.DATA, early.id, data);
    ctx.sendFrame(FRAME_TYPES.END, early.id);
    await expect(early.opening).rejects.toThrow(
      "Stream ended before response headers arrived",
    );
    expect(early.onEvent).not.toHaveBeenCalled();
    const valid = open();
    respond(valid.id);
    ctx.sendFrame(FRAME_TYPES.DATA, valid.id, encoder.encode("data: tail"));
    ctx.sendFrame(FRAME_TYPES.END, valid.id);
    const sub = await valid.opening;
    expect(valid.onEvent).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ data: "tail" }),
    );
    expect(sub.isEnded()).toBe(true);
    await expect(sub.done).resolves.toBeUndefined();
    expect(getEventListeners(valid.controller.signal, "abort")).toHaveLength(0);
    expect(resets()).toEqual([]);
  });

  it("releases every failed REQUEST slot without sending a reset", async () => {
    const { client, open, respond, ctx } = await connect();
    const path = "/".repeat(MAX_FRAME_PAYLOAD + 1);
    for (let i = 0; i <= MAX_OPEN_STREAMS; i++) {
      await expect(
        client.openEventStream({ path, onEvent: vi.fn() }),
      ).rejects.toThrow("Frame payload");
    }
    expect(ctx.receivedFrames()).toHaveLength(0);
    const { opening, id } = open();
    respond(id);
    (await opening).close();
  });

  it.each(["REQUEST", "END"])(
    "cleans up a synchronous %s send failure",
    async (kind) => {
      const { socket, open, resets } = await connect();
      const send = socket.send.bind(socket);
      const error = new Error("send failed");
      const spy = vi.spyOn(socket, "send");
      if (kind === "END") spy.mockImplementationOnce(send);
      spy.mockImplementationOnce((bytes) => {
        // The transport may have accepted the write before reporting failure.
        send(bytes);
        throw error;
      });
      const { opening, controller, id } = open();
      await expect(opening).rejects.toBe(error);
      expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
      controller.abort();
      expect(resets()).toEqual(
        kind === "END" ? [[id, { code: "CANCELED" }]] : [],
      );
    },
  );

  it("keeps a reentrant close error and never sends END on the dead socket", async () => {
    const { socket, open, resets } = await connect();
    const spy = vi.spyOn(socket, "send").mockImplementationOnce(() => {
      socket.onclose?.({ code: 4408, reason: "idle" } as CloseEvent);
      throw new Error("late send failure");
    });
    const { opening, controller } = open();
    await expect(opening).rejects.toMatchObject({
      name: "RelayCloseError",
      code: 4408,
    });
    expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
    expect(spy).toHaveBeenCalledOnce();
    expect(resets()).toEqual([]);
  });
});

describe("RelayMuxClient end-to-end encrypted sessions", () => {
  it("completes Noise_XK handshake, multiplexes requests, decodes SSE streams, and handles heartbeat", async () => {
    const host = generateKeyPair();
    const hostId = hostIdOf(host.publicKey);
    const server = createMockNoiseServer({
      hostKeyPair: host,
      onRequest({ streamId, head, body }, ctx) {
        if (head.path === "/v0/me") {
          ctx.sendFrame(
            FRAME_TYPES.RESPONSE,
            streamId,
            encoder.encode(
              JSON.stringify({
                status: 200,
                headers: { "Content-Type": ["application/json"] },
              }),
            ),
          );
          ctx.sendFrame(
            FRAME_TYPES.DATA,
            streamId,
            encoder.encode(JSON.stringify({ account: { id: "acct_1" } })),
          );
          ctx.sendFrame(FRAME_TYPES.END, streamId);
          return;
        }
        if (
          head.path === "/v0/rooms/room_1/messages" &&
          head.method === "POST"
        ) {
          const parsed = JSON.parse(decoder.decode(body)) as {
            raw_message: string;
          };
          ctx.sendFrame(
            FRAME_TYPES.RESPONSE,
            streamId,
            encoder.encode(JSON.stringify({ status: 201, headers: {} })),
          );
          ctx.sendFrame(
            FRAME_TYPES.DATA,
            streamId,
            encoder.encode(
              JSON.stringify({ id: "msg_99", raw_message: parsed.raw_message }),
            ),
          );
          ctx.sendFrame(FRAME_TYPES.END, streamId);
          return;
        }
        if (head.path === "/v0/rooms/room_1/events") {
          ctx.sendFrame(
            FRAME_TYPES.RESPONSE,
            streamId,
            encoder.encode(
              JSON.stringify({
                status: 200,
                headers: { "Content-Type": ["text/event-stream"] },
              }),
            ),
          );
          ctx.sendFrame(
            FRAME_TYPES.DATA,
            streamId,
            encoder.encode('event: room.event\nid: 7\ndata: {"kind":"message.'),
          );
          ctx.sendFrame(
            FRAME_TYPES.DATA,
            streamId,
            encoder.encode('created"}\n\n'),
          );
          ctx.sendFrame(FRAME_TYPES.END, streamId);
          return;
        }
        ctx.sendFrame(
          FRAME_TYPES.RESPONSE,
          streamId,
          encoder.encode(JSON.stringify({ status: 404, headers: {} })),
        );
        ctx.sendFrame(
          FRAME_TYPES.DATA,
          streamId,
          encoder.encode(
            JSON.stringify({
              error: { code: "NOT_FOUND", message: "missing" },
            }),
          ),
        );
        ctx.sendFrame(FRAME_TYPES.END, streamId);
      },
    });

    const pairUri = parsePairUri(
      formatPairUri({
        name: "Studio Mac",
        hostKey: encodeKey(host.publicKey),
        invite: "invite_e2ee_123",
        lan: ["ws://192.168.1.99:7787"],
        relays: [
          { id: "r1", url: "wss://relay.lingerx.example", label: "Cloud" },
        ],
      }),
    );

    const onPong = vi.fn();
    const client = await RelayMuxClient.connectWithPairUri({
      pairUri,
      deviceName: "Remote Browser Test",
      platform: "macos",
      pageProtocol: "https:",
      keepaliveIntervalMs: 0,
      webSocketFactory: server.webSocketFactory,
      onPong,
    });

    expect(client.hostId).toBe(hostId);
    expect(client.routeTier).toBe("relay");
    expect(server.dialedUrls()).toEqual([
      `wss://relay.lingerx.example/v1/connect/${hostId}`,
    ]);
    expect(server.getContext()?.receivedHello()).toEqual({
      type: "pair",
      invite: "invite_e2ee_123",
      name: "Remote Browser Test",
      platform: "ios",
    });

    const [me, posted] = await Promise.all([
      client.requestJson<{ account: { id: string } }>({
        method: "GET",
        path: "/v0/me",
      }),
      client.requestJson<{ id: string; raw_message: string }>({
        method: "POST",
        path: "/v0/rooms/room_1/messages",
        body: { raw_message: "hello encrypted" },
      }),
    ]);

    expect(me.account.id).toBe("acct_1");
    expect(posted).toEqual({ id: "msg_99", raw_message: "hello encrypted" });

    await expect(
      client.requestJson({ method: "GET", path: "/v0/missing" }),
    ).rejects.toMatchObject({
      status: 404,
      code: "NOT_FOUND",
    } satisfies Partial<RelayHttpError>);

    const events: RelaySseEvent[] = [];
    const sub = await client.openEventStream({
      path: "/v0/rooms/room_1/events",
      onEvent: (ev) => events.push(ev),
    });
    await sub.done;
    expect(events).toEqual([
      {
        event: "room.event",
        id: "7",
        data: '{"kind":"message.created"}',
      },
    ]);

    client.sendPing();
    await vi.waitFor(() => expect(onPong).toHaveBeenCalledOnce());
    expect(server.getContext()?.receivedPings()).toBe(1);
    expect(client.getLastPongAtMs()).not.toBeNull();

    client.disconnect();
    expect(client.isClosed()).toBe(true);
    await expect(
      client.requestJson({ method: "GET", path: "/v0/me" }),
    ).rejects.toBeInstanceOf(RelaySessionClosedError);
  });

  it("handles pending approval flow and stream reset codes cleanly", async () => {
    const host = generateKeyPair();
    const server = createMockNoiseServer({
      hostKeyPair: host,
      welcome: {
        type: "pending",
        phone_id: "phone_pending_1",
        name: "Studio Mac",
        code: "482910",
        lan: [],
        relays: [],
      },
      onRequest({ streamId }, ctx) {
        ctx.sendFrame(
          FRAME_TYPES.RESET,
          streamId,
          encoder.encode(JSON.stringify({ code: "PAIRING_PENDING" })),
        );
      },
    });

    const onApproved = vi.fn();
    const client = await RelayMuxClient.connect({
      endpointUrl: "wss://relay.lingerx.example",
      routeTier: "relay",
      hostPublicKey: host.publicKey,
      hello: { type: "pair", invite: "inv_pending", name: "Browser" },
      keepaliveIntervalMs: 0,
      webSocketFactory: server.webSocketFactory,
      onApproved,
    });

    expect(client.isPending()).toBe(true);
    expect(client.getConfirmationCode()).toBe("482910");

    await expect(
      client.requestJson({ method: "GET", path: "/v0/me" }),
    ).rejects.toMatchObject({
      code: "PAIRING_PENDING",
    } satisfies Partial<RelayStreamResetError>);

    const waitPromise = client.waitApproved();
    server
      .getContext()
      ?.sendFrame(
        FRAME_TYPES.CONTROL,
        CONTROL_STREAM_ID,
        encoder.encode(JSON.stringify({ type: "approved" })),
      );
    await waitPromise;

    expect(client.isPending()).toBe(false);
    expect(client.getConfirmationCode()).toBe("");
    expect(onApproved).toHaveBeenCalledOnce();
    client.disconnect();
  });

  it("fails fast on cryptographic refusal without dialing fallback candidates", async () => {
    const host = generateKeyPair();
    const server = createMockNoiseServer({
      hostKeyPair: host,
      welcome: {
        type: "error",
        code: "INVITE_INVALID",
      },
    });
    const pairUri = parsePairUri(
      formatPairUri({
        hostKey: encodeKey(host.publicKey),
        invite: "expired_invite",
        lan: ["ws://192.168.1.10:7787"],
        relays: [
          { id: "r1", url: "wss://relay.lingerx.example", label: "Cloud" },
        ],
      }),
    );

    await expect(
      RelayMuxClient.connectWithPairUri({
        pairUri,
        pageProtocol: "http:",
        keepaliveIntervalMs: 0,
        webSocketFactory: server.webSocketFactory,
      }),
    ).rejects.toMatchObject({
      code: "INVITE_INVALID",
    } satisfies Partial<RelayRefusedError>);

    expect(server.dialedUrls()).toHaveLength(1);
  });

  it("falls over from unreachable LAN endpoint to Relay endpoint automatically", async () => {
    const host = generateKeyPair();
    const hostId = hostIdOf(host.publicKey);
    const server = createMockNoiseServer({
      hostKeyPair: host,
      failUrls: new Set([`ws://192.168.1.10:7787/v1/connect/${hostId}`]),
    });
    const pairUri = parsePairUri(
      formatPairUri({
        hostKey: encodeKey(host.publicKey),
        invite: "inv_failover",
        lan: ["ws://192.168.1.10:7787"],
        relays: [
          { id: "r1", url: "wss://relay.lingerx.example", label: "Cloud" },
        ],
      }),
    );

    const client = await RelayMuxClient.connectWithPairUri({
      pairUri,
      pageProtocol: "http:",
      keepaliveIntervalMs: 0,
      webSocketFactory: server.webSocketFactory,
    });

    expect(client.routeTier).toBe("relay");
    expect(server.dialedUrls()).toEqual([
      `ws://192.168.1.10:7787/v1/connect/${hostId}`,
      `wss://relay.lingerx.example/v1/connect/${hostId}`,
    ]);
    client.disconnect();
  });

  it("reports SSE failures during opening and on the active subscription", async () => {
    const host = generateKeyPair();
    const server = createMockNoiseServer({ hostKeyPair: host });
    const client = await RelayMuxClient.connect({
      endpointUrl: "wss://relay.lingerx.example",
      routeTier: "relay",
      hostPublicKey: host.publicKey,
      hello: { type: "pair", invite: "inv_sse_abort", name: "Browser" },
      keepaliveIntervalMs: 0,
      webSocketFactory: server.webSocketFactory,
    });

    try {
      const ctx = server.getContext()!;
      const openRoom = (room: string, signal?: AbortSignal) =>
        client.openEventStream({
          path: `/v0/events?room=${room}%3A0`,
          onEvent: () => undefined,
          signal,
        });
      const controller = new AbortController();
      const opening = openRoom("room_1", controller.signal);
      controller.abort();
      await expect(opening).rejects.toThrow("Request aborted");
      expect(ctx.receivedFrames().at(-1)?.kind).toBe(FRAME_TYPES.RESET);

      const next = openRoom("room_2");
      const streamId = ctx.receivedFrames().at(-1)!.streamId;
      ctx.sendFrame(
        FRAME_TYPES.RESPONSE,
        streamId,
        encoder.encode(
          JSON.stringify({
            status: 200,
            headers: { "Content-Type": ["text/event-stream"] },
          }),
        ),
      );
      const sub = await next;
      ctx.sendFrame(
        FRAME_TYPES.RESET,
        streamId,
        encoder.encode(JSON.stringify({ code: "DENIED" })),
      );
      await expect(sub.done).rejects.toMatchObject({
        name: "RelayStreamResetError",
        code: "DENIED",
      });

      const ended = openRoom("room_3");
      ctx.sendFrame(FRAME_TYPES.END, ctx.receivedFrames().at(-1)!.streamId);
      await expect(ended).rejects.toThrow(
        "Stream ended before response headers arrived",
      );
    } finally {
      client.disconnect();
    }
  });

  it("rejects openEventStream when the server replies with application/json instead of text/event-stream (#1098)", async () => {
    const host = generateKeyPair();
    const server = createMockNoiseServer({
      hostKeyPair: host,
      onRequest({ streamId, head }, ctx) {
        if (head.path.startsWith("/v0/events")) {
          ctx.sendFrame(
            FRAME_TYPES.RESPONSE,
            streamId,
            encoder.encode(
              JSON.stringify({
                status: 200,
                headers: { "Content-Type": ["application/json"] },
              }),
            ),
          );
          ctx.sendFrame(
            FRAME_TYPES.DATA,
            streamId,
            encoder.encode(JSON.stringify({ items: [] })),
          );
          ctx.sendFrame(FRAME_TYPES.END, streamId);
        }
      },
    });

    const client = await RelayMuxClient.connect({
      endpointUrl: "wss://relay.lingerx.example",
      routeTier: "relay",
      hostPublicKey: host.publicKey,
      hello: { type: "pair", invite: "inv_sse_json", name: "Browser" },
      keepaliveIntervalMs: 0,
      webSocketFactory: server.webSocketFactory,
    });

    await expect(
      client.openEventStream({
        path: "/v0/events?room=room_1%3A0",
        onEvent: () => undefined,
      }),
    ).rejects.toMatchObject({
      status: 200,
      code: "INVALID_EVENT_STREAM",
    } satisfies Partial<RelayHttpError>);

    client.disconnect();
  });
});
