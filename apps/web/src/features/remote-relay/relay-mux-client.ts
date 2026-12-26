import {
  AEAD_TAG_LENGTH,
  concatBytes,
  generateKeyPair,
  hostIdOf,
  MAX_NOISE_MESSAGE_BYTES,
  NoiseCipherState,
  NoiseError,
  NoiseXKInitiator,
  type X25519KeyPair,
  zeroKeyPair,
} from "./noise-xk";
import type { ParsedPairUri } from "./pair-uri";

export const FRAME_HEADER_SIZE = 5;
export const MAX_MESSAGE_BYTES = 70_000;
export const MAX_CONTROL_BYTES = 4_096;
export const MAX_FRAME_PAYLOAD =
  MAX_NOISE_MESSAGE_BYTES - AEAD_TAG_LENGTH - FRAME_HEADER_SIZE;
export const DATA_CHUNK_BYTES = 60 * 1024;
export const STREAM_WINDOW_BYTES = 256 * 1024;
export const MAX_OPEN_STREAMS = 64;
export const CONTROL_STREAM_ID = 0;

export const DEFAULT_HANDSHAKE_TIMEOUT_MS = 10_000;
export const DEFAULT_KEEPALIVE_INTERVAL_MS = 25_000;

export const FRAME_TYPES = {
  REQUEST: 1,
  DATA: 2,
  END: 3,
  RESPONSE: 4,
  RESET: 5,
  SOCKET: 6,
  TEXT: 7,
  CONTROL: 8,
  WINDOW: 9,
} as const;

export type FrameType = (typeof FRAME_TYPES)[keyof typeof FRAME_TYPES];

export const RELAY_CLOSE_CODES = {
  HOST_OFFLINE: 4404,
  HOST_SILENT: 4408,
  TOO_LARGE: 4413,
  RATE_LIMITED: 4429,
} as const;

export const SESSION_CLOSE_CODES = {
  NORMAL: 1000,
  PROTOCOL: 4400,
  REFUSED: 4403,
  IDLE: 4408,
} as const;

export type RouteTier = "lan" | "tailscale" | "vpn" | "relay";
export type RoutePreference =
  | "auto"
  | "virtual_lan_only"
  | "skip_virtual_lan"
  | "relay"
  | "lan";

export interface RouteCandidate {
  tier: RouteTier;
  url: string;
  label: string;
}

export interface MuxFrame {
  kind: FrameType;
  streamId: number;
  payload: Uint8Array;
}

export interface HelloPayload {
  type: "pair" | "resume";
  invite?: string;
  name?: string;
  platform?: "ios" | "android";
}

export interface WelcomeRelayEndpoint {
  id: string;
  url: string;
  label: string;
  spki_pins?: string[];
}

export interface WelcomePayload {
  type: "welcome" | "pending" | "error";
  phone_id?: string;
  name?: string;
  lan?: string[];
  vpn?: string[];
  relay?: string;
  relays?: WelcomeRelayEndpoint[];
  code?: string;
}

export interface ControlMessage {
  type: string;
  code?: string;
}

export interface RequestHead {
  method: string;
  path: string;
  headers: Record<string, string[]>;
}

export interface ResponseHead {
  status: number;
  headers: Record<string, string[]>;
}

export interface RelayHttpResponse {
  status: number;
  headers: Record<string, string[]>;
  body: Uint8Array;
}

export interface RelaySseEvent {
  event: string;
  data: string;
  id?: string;
}

export interface RelayStreamSubscription {
  close: () => void;
  done: Promise<void>;
  isEnded: () => boolean;
}

export interface BinaryWebSocket {
  binaryType: string;
  readonly readyState: number;
  onopen: ((event: Event) => void) | null;
  onmessage: ((event: MessageEvent) => void) | null;
  onerror: ((event: Event) => void) | null;
  onclose: ((event: CloseEvent) => void) | null;
  send(data: ArrayBuffer | ArrayBufferView): void;
  close(code?: number, reason?: string): void;
}

export type WebSocketFactory = (url: string) => BinaryWebSocket;

export interface RelayConnectOptions {
  endpointUrl: string;
  routeTier: RouteTier;
  hostPublicKey: Uint8Array;
  clientKeyPair?: X25519KeyPair;
  hello: HelloPayload;
  handshakeTimeoutMs?: number;
  keepaliveIntervalMs?: number;
  webSocketFactory?: WebSocketFactory;
  onApproved?: () => void;
  onClose?: (error: Error) => void;
  onPong?: (timestampMs: number) => void;
}

export interface RelayPairConnectOptions {
  pairUri: ParsedPairUri;
  deviceName?: string;
  platform?: string;
  clientKeyPair?: X25519KeyPair;
  routePreference?: RoutePreference;
  pageProtocol?: string;
  handshakeTimeoutMs?: number;
  keepaliveIntervalMs?: number;
  webSocketFactory?: WebSocketFactory;
  onApproved?: () => void;
  onClose?: (error: Error) => void;
  onPong?: (timestampMs: number) => void;
}

export class RelayRefusedError extends Error {
  readonly code: string;

  constructor(code: string) {
    super(`Remote host refused session: ${code}`);
    this.name = "RelayRefusedError";
    this.code = code;
  }
}

export class RelayStreamResetError extends Error {
  readonly code: string;

  constructor(code: string) {
    super(`Remote stream reset: ${code}`);
    this.name = "RelayStreamResetError";
    this.code = code;
  }
}

export class RelayCloseError extends Error {
  readonly code: number;
  readonly reason: string;

  constructor(code: number, reason: string) {
    super(
      reason
        ? `Relay connection closed (${code}): ${reason}`
        : `Relay connection closed (${code})`,
    );
    this.name = "RelayCloseError";
    this.code = code;
    this.reason = reason;
  }
}

export class RelayHttpError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message || `Remote request failed with HTTP ${status}`);
    this.name = "RelayHttpError";
    this.status = status;
    this.code = code;
  }
}

export class RelaySessionClosedError extends Error {
  constructor(message = "Relay session is closed") {
    super(message);
    this.name = "RelaySessionClosedError";
  }
}

const EMPTY_BYTES = new Uint8Array(0);
const WS_OPEN = 1;
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8");

export function normalizeBrowserPlatform(raw?: string): "ios" | "android" {
  const value = (
    raw ?? (typeof navigator !== "undefined" ? navigator.userAgent : "")
  )
    .trim()
    .toLowerCase();
  if (
    value === "ios" ||
    value === "darwin" ||
    value === "macos" ||
    value.includes("mac os") ||
    value.includes("macintosh") ||
    value.includes("iphone") ||
    value.includes("ipad")
  ) {
    return "ios";
  }
  return "android";
}

export function defaultBrowserDeviceName(): string {
  if (typeof navigator === "undefined") return "Remote Browser";
  const ua = navigator.userAgent;
  if (/Edg\//u.test(ua)) return "Remote Browser (Edge)";
  if (/Firefox\//u.test(ua)) return "Remote Browser (Firefox)";
  if (/Chrome\//u.test(ua) && !/Edg\//u.test(ua)) {
    return "Remote Browser (Chrome)";
  }
  if (/Safari\//u.test(ua) && !/Chrome\//u.test(ua)) {
    return "Remote Browser (Safari)";
  }
  return "Remote Browser";
}

export function buildConnectUrl(baseUrl: string, hostId: string): string {
  const trimmed = baseUrl.trim();
  if (!trimmed) {
    throw new Error("Endpoint URL is empty");
  }
  if (!hostId.trim()) {
    throw new Error("Host ID is empty");
  }
  const parsed = new URL(trimmed);
  const protocol = parsed.protocol.toLowerCase();
  if (protocol === "http:") {
    parsed.protocol = "ws:";
  } else if (protocol === "https:") {
    parsed.protocol = "wss:";
  } else if (protocol !== "ws:" && protocol !== "wss:") {
    throw new Error(`Unsupported endpoint protocol: ${parsed.protocol}`);
  }
  if (!parsed.host) {
    throw new Error("Endpoint URL is missing host");
  }
  const suffix = `/v1/connect/${encodeURIComponent(hostId)}`;
  const cleanPath = parsed.pathname.replace(/\/+$/u, "");
  if (!cleanPath.endsWith(suffix)) {
    parsed.pathname = `${cleanPath}${suffix}`;
  } else {
    parsed.pathname = cleanPath;
  }
  parsed.search = "";
  parsed.hash = "";
  return parsed.toString();
}

export function selectRouteCandidates(
  pairUri: ParsedPairUri,
  options?: {
    routePreference?: RoutePreference;
    pageProtocol?: string;
  },
): RouteCandidate[] {
  const preference = options?.routePreference ?? "auto";
  const pageProtocol = (
    options?.pageProtocol ??
    (typeof window !== "undefined" ? window.location.protocol : "http:")
  ).toLowerCase();
  const isHttpsPage = pageProtocol === "https:";

  const lanCandidates: RouteCandidate[] = pairUri.lan.map((url) => ({
    tier: "lan",
    url,
    label: "LAN",
  }));
  const tailscaleCandidates: RouteCandidate[] = pairUri.tailscale.map(
    (url) => ({
      tier: "tailscale",
      url,
      label: "Tailscale",
    }),
  );
  const vpnCandidates: RouteCandidate[] = pairUri.vpn.map((url) => ({
    tier: "vpn",
    url,
    label: "Virtual LAN",
  }));
  const relayCandidates: RouteCandidate[] = pairUri.relays.map((relay) => ({
    tier: "relay",
    url: relay.url,
    label: relay.label || "Relay",
  }));

  let ordered: RouteCandidate[];
  if (preference === "relay") {
    ordered = relayCandidates;
  } else if (preference === "lan") {
    ordered = isHttpsPage
      ? lanCandidates.filter((candidate) => isAllowedOnHttpsPage(candidate.url))
      : lanCandidates;
  } else if (preference === "virtual_lan_only") {
    const virtualLanCandidates = [...tailscaleCandidates, ...vpnCandidates];
    ordered = isHttpsPage
      ? virtualLanCandidates.filter((candidate) =>
          isAllowedOnHttpsPage(candidate.url),
        )
      : virtualLanCandidates;
  } else if (preference === "skip_virtual_lan") {
    const allowedLan = isHttpsPage
      ? lanCandidates.filter((candidate) => isAllowedOnHttpsPage(candidate.url))
      : lanCandidates;
    ordered = [...allowedLan, ...relayCandidates];
  } else if (isHttpsPage) {
    const secureDirect = [
      ...lanCandidates,
      ...tailscaleCandidates,
      ...vpnCandidates,
    ].filter((candidate) => isAllowedOnHttpsPage(candidate.url));
    ordered = [...secureDirect, ...relayCandidates];
  } else {
    ordered = [
      ...lanCandidates,
      ...tailscaleCandidates,
      ...vpnCandidates,
      ...relayCandidates,
    ];
  }

  const seen = new Set<string>();
  return ordered.filter((candidate) => {
    if (seen.has(candidate.url)) return false;
    seen.add(candidate.url);
    return true;
  });
}

export function encodeFrame(
  kind: FrameType,
  streamId: number,
  payload: Uint8Array = EMPTY_BYTES,
): Uint8Array {
  if (kind < FRAME_TYPES.REQUEST || kind > FRAME_TYPES.WINDOW) {
    throw new Error(`Invalid frame kind: ${String(kind)}`);
  }
  if (payload.length > MAX_FRAME_PAYLOAD) {
    throw new Error(
      `Frame payload of ${payload.length} bytes exceeds ${MAX_FRAME_PAYLOAD}`,
    );
  }
  const out = new Uint8Array(FRAME_HEADER_SIZE + payload.length);
  out[0] = kind;
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  view.setUint32(1, streamId >>> 0, false);
  if (payload.length > 0) {
    out.set(payload, FRAME_HEADER_SIZE);
  }
  return out;
}

export function decodeFrame(raw: Uint8Array): MuxFrame {
  if (raw.length < FRAME_HEADER_SIZE) {
    throw new Error("Malformed frame: shorter than 5-byte header");
  }
  const kind = raw[0]!;
  if (kind < FRAME_TYPES.REQUEST || kind > FRAME_TYPES.WINDOW) {
    throw new Error(`Malformed frame: unknown kind ${kind}`);
  }
  const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const streamId = view.getUint32(1, false);
  return {
    kind: kind as FrameType,
    streamId,
    payload: raw.subarray(FRAME_HEADER_SIZE),
  };
}

export function decodeWindowIncrement(payload: Uint8Array): number {
  if (payload.length !== 4) {
    throw new Error("Malformed window frame: expected 4 bytes");
  }
  const view = new DataView(
    payload.buffer,
    payload.byteOffset,
    payload.byteLength,
  );
  return view.getUint32(0, false);
}

interface PendingStream {
  readonly id: number;
  responseHead: ResponseHead | null;
  chunks: Uint8Array[];
  sendWindow: number;
  windowWaiters: (() => void)[];
  onHead?: (head: ResponseHead) => void;
  removeAbortListener?: () => void;
  onData?: (chunk: Uint8Array) => void;
  onEnd?: () => void;
  onError?: (error: Error) => void;
  finished: boolean;
}

class BinaryMessageReader {
  private readonly queue: Uint8Array[] = [];
  private readonly waiters: {
    resolve: (bytes: Uint8Array) => void;
    reject: (error: Error) => void;
  }[] = [];
  private closedError: Error | null = null;
  private readChain: Promise<void> = Promise.resolve();

  pushEvent(data: unknown): void {
    if (this.closedError) return;
    if (data instanceof Uint8Array) {
      this.enqueueBytes(data);
      return;
    }
    if (ArrayBuffer.isView(data)) {
      this.enqueueBytes(
        new Uint8Array(data.buffer, data.byteOffset, data.byteLength),
      );
      return;
    }
    if (data instanceof ArrayBuffer) {
      this.enqueueBytes(new Uint8Array(data));
      return;
    }
    if (typeof Blob !== "undefined" && data instanceof Blob) {
      this.readChain = this.readChain.then(async () => {
        if (this.closedError) return;
        const buf = await data.arrayBuffer();
        this.enqueueBytes(new Uint8Array(buf));
      });
    }
  }

  fail(error: Error): void {
    if (this.closedError) return;
    this.closedError = error;
    while (this.waiters.length > 0) {
      const waiter = this.waiters.shift()!;
      waiter.reject(error);
    }
  }

  readNext(timeoutMs: number): Promise<Uint8Array> {
    if (this.queue.length > 0) {
      return Promise.resolve(this.queue.shift()!);
    }
    if (this.closedError) {
      return Promise.reject(this.closedError);
    }
    return new Promise<Uint8Array>((resolve, reject) => {
      const timer = setTimeout(() => {
        const index = this.waiters.indexOf(entry);
        if (index >= 0) this.waiters.splice(index, 1);
        reject(new Error("Timed out waiting for Noise_XK handshake frame"));
      }, timeoutMs);
      const entry = {
        resolve: (bytes: Uint8Array) => {
          clearTimeout(timer);
          resolve(bytes);
        },
        reject: (error: Error) => {
          clearTimeout(timer);
          reject(error);
        },
      };
      this.waiters.push(entry);
    });
  }

  drainBuffered(): Uint8Array[] {
    return this.queue.splice(0, this.queue.length);
  }

  private enqueueBytes(bytes: Uint8Array): void {
    if (this.closedError) return;
    if (bytes.length > MAX_MESSAGE_BYTES) {
      this.fail(
        new RelayCloseError(
          RELAY_CLOSE_CODES.TOO_LARGE,
          "Incoming frame exceeds max message bytes",
        ),
      );
      return;
    }
    const waiter = this.waiters.shift();
    if (waiter) {
      waiter.resolve(bytes);
    } else {
      this.queue.push(bytes);
    }
  }
}

export class RelayMuxClient {
  readonly routeTier: RouteTier;
  readonly endpointUrl: string;
  readonly hostId: string;
  readonly welcome: WelcomePayload;

  private readonly socket: BinaryWebSocket;
  private readonly sendCipher: NoiseCipherState;
  private readonly recvCipher: NoiseCipherState;
  private readonly clientKeyPair: X25519KeyPair;
  private readonly streams = new Map<number, PendingStream>();
  private readonly approvedWaiters: {
    resolve: () => void;
    reject: (error: Error) => void;
  }[] = [];

  private nextStreamId = 1;
  private pending: boolean;
  private confirmationCode: string;
  private closed = false;
  private closeError: Error | null = null;
  private keepaliveTimer: ReturnType<typeof setInterval> | null = null;
  private lastPongAtMs: number | null = null;
  private readonly onApproved?: () => void;
  private readonly onClose?: (error: Error) => void;
  private readonly onPong?: (timestampMs: number) => void;
  private inboundChain: Promise<void> = Promise.resolve();

  private constructor(params: {
    socket: BinaryWebSocket;
    sendCipher: NoiseCipherState;
    recvCipher: NoiseCipherState;
    clientKeyPair: X25519KeyPair;
    routeTier: RouteTier;
    endpointUrl: string;
    hostId: string;
    welcome: WelcomePayload;
    bufferedFrames: Uint8Array[];
    keepaliveIntervalMs: number;
    onApproved?: () => void;
    onClose?: (error: Error) => void;
    onPong?: (timestampMs: number) => void;
  }) {
    this.socket = params.socket;
    this.sendCipher = params.sendCipher;
    this.recvCipher = params.recvCipher;
    this.clientKeyPair = params.clientKeyPair;
    this.routeTier = params.routeTier;
    this.endpointUrl = params.endpointUrl;
    this.hostId = params.hostId;
    this.welcome = params.welcome;
    this.pending = params.welcome.type === "pending";
    this.confirmationCode = params.welcome.code ?? "";
    this.onApproved = params.onApproved;
    this.onClose = params.onClose;
    this.onPong = params.onPong;

    this.socket.onmessage = (event) => {
      this.handleSocketMessage(event.data);
    };
    this.socket.onerror = () => {
      this.terminate(new RelaySessionClosedError("WebSocket transport error"));
    };
    this.socket.onclose = (event) => {
      const code = typeof event?.code === "number" ? event.code : 1006;
      const reason = typeof event?.reason === "string" ? event.reason : "";
      this.terminate(new RelayCloseError(code, reason));
    };

    for (const frameBytes of params.bufferedFrames) {
      this.processEncryptedFrame(frameBytes);
    }

    if (params.keepaliveIntervalMs > 0) {
      this.keepaliveTimer = setInterval(() => {
        if (!this.closed) {
          this.sendPing();
        }
      }, params.keepaliveIntervalMs);
    }
  }

  static async connect(options: RelayConnectOptions): Promise<RelayMuxClient> {
    const hostId = hostIdOf(options.hostPublicKey);
    const connectUrl = buildConnectUrl(options.endpointUrl, hostId);
    const timeoutMs =
      options.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS;
    const keepaliveMs =
      options.keepaliveIntervalMs ?? DEFAULT_KEEPALIVE_INTERVAL_MS;

    const ownsKeyPair = !options.clientKeyPair;
    const keyPair = options.clientKeyPair
      ? {
          privateKey: options.clientKeyPair.privateKey.slice(),
          publicKey: options.clientKeyPair.publicKey.slice(),
        }
      : generateKeyPair();

    const factory = options.webSocketFactory ?? defaultWebSocketFactory;
    let socket: BinaryWebSocket;
    try {
      socket = factory(connectUrl);
      socket.binaryType = "arraybuffer";
    } catch (error) {
      zeroKeyPair(keyPair);
      throw error instanceof Error ? error : new Error(String(error));
    }

    const reader = new BinaryMessageReader();
    const initiator = new NoiseXKInitiator({
      staticKeyPair: keyPair,
      remoteStaticPublicKey: options.hostPublicKey,
    });

    let sendCipher: NoiseCipherState | null = null;
    let recvCipher: NoiseCipherState | null = null;

    const cleanupOnFailure = (closeCode: number, closeReason: string) => {
      initiator.destroy();
      sendCipher?.destroy();
      recvCipher?.destroy();
      zeroKeyPair(keyPair);
      try {
        socket.close(closeCode, closeReason);
      } catch {
        // Ignore secondary close error on already failed sockets.
      }
    };

    try {
      await waitForSocketOpen(socket, reader, timeoutMs);

      const first = initiator.writeFirst();
      socket.send(first);

      const second = await reader.readNext(timeoutMs);
      initiator.readSecond(second);

      const hello: HelloPayload =
        options.hello.type === "pair"
          ? {
              type: "pair",
              invite: options.hello.invite?.trim(),
              name: (
                options.hello.name?.trim() || defaultBrowserDeviceName()
              ).slice(0, 80),
              platform: normalizeBrowserPlatform(options.hello.platform),
            }
          : { type: "resume" };

      const thirdResult = initiator.writeThird(
        textEncoder.encode(JSON.stringify(hello)),
      );
      sendCipher = thirdResult.send;
      recvCipher = thirdResult.recv;
      socket.send(thirdResult.message);

      const welcomeCiphertext = await reader.readNext(timeoutMs);
      const welcomePlain = recvCipher.decryptWithAd(
        EMPTY_BYTES,
        welcomeCiphertext,
      );
      const welcome = JSON.parse(
        textDecoder.decode(welcomePlain),
      ) as WelcomePayload;

      if (welcome.type === "error") {
        const code = welcome.code?.trim() || "REFUSED";
        cleanupOnFailure(SESSION_CLOSE_CODES.REFUSED, code);
        throw new RelayRefusedError(code);
      }
      if (welcome.type !== "welcome" && welcome.type !== "pending") {
        cleanupOnFailure(SESSION_CLOSE_CODES.PROTOCOL, "handshake");
        throw new NoiseError(
          `Unexpected welcome type: ${String(welcome.type)}`,
        );
      }

      return new RelayMuxClient({
        socket,
        sendCipher,
        recvCipher,
        clientKeyPair: keyPair,
        routeTier: options.routeTier,
        endpointUrl: options.endpointUrl,
        hostId,
        welcome,
        bufferedFrames: reader.drainBuffered(),
        keepaliveIntervalMs: keepaliveMs,
        onApproved: options.onApproved,
        onClose: options.onClose,
        onPong: options.onPong,
      });
    } catch (error) {
      if (ownsKeyPair || !(error instanceof RelayRefusedError)) {
        cleanupOnFailure(SESSION_CLOSE_CODES.PROTOCOL, "handshake");
      }
      throw error;
    }
  }

  static async connectWithPairUri(
    options: RelayPairConnectOptions,
  ): Promise<RelayMuxClient> {
    const candidates = selectRouteCandidates(options.pairUri, {
      routePreference: options.routePreference,
      pageProtocol: options.pageProtocol,
    });
    if (candidates.length === 0) {
      throw new Error(
        "No reachable relay, LAN, or virtual LAN endpoints available",
      );
    }

    const ephemeralKeyPair = options.clientKeyPair ?? generateKeyPair();
    let lastError: Error | null = null;
    try {
      for (const candidate of candidates) {
        try {
          return await RelayMuxClient.connect({
            endpointUrl: candidate.url,
            routeTier: candidate.tier,
            hostPublicKey: options.pairUri.hostPublicKey,
            clientKeyPair: ephemeralKeyPair,
            hello: {
              type: "pair",
              invite: options.pairUri.invite,
              name: options.deviceName || defaultBrowserDeviceName(),
              platform: normalizeBrowserPlatform(options.platform),
            },
            handshakeTimeoutMs: options.handshakeTimeoutMs,
            keepaliveIntervalMs: options.keepaliveIntervalMs,
            webSocketFactory: options.webSocketFactory,
            onApproved: options.onApproved,
            onClose: options.onClose,
            onPong: options.onPong,
          });
        } catch (error) {
          if (error instanceof RelayRefusedError) {
            throw error;
          }
          lastError = error instanceof Error ? error : new Error(String(error));
        }
      }
      throw lastError ?? new Error("All Noise_XK routes failed");
    } finally {
      if (!options.clientKeyPair) {
        zeroKeyPair(ephemeralKeyPair);
      }
    }
  }

  isPending(): boolean {
    return this.pending;
  }

  isClosed(): boolean {
    return this.closed;
  }

  getConfirmationCode(): string {
    return this.confirmationCode;
  }

  getLastPongAtMs(): number | null {
    return this.lastPongAtMs;
  }

  getClientPublicKey(): Uint8Array {
    return this.clientKeyPair.publicKey.slice();
  }

  waitApproved(signal?: AbortSignal): Promise<void> {
    if (!this.pending) {
      return this.closed
        ? Promise.reject(this.closeError ?? new RelaySessionClosedError())
        : Promise.resolve();
    }
    if (this.closed) {
      return Promise.reject(this.closeError ?? new RelaySessionClosedError());
    }
    if (signal?.aborted) {
      return Promise.reject(new Error("Approval wait aborted"));
    }

    return new Promise<void>((resolve, reject) => {
      const onAbort = () => {
        const index = this.approvedWaiters.indexOf(entry);
        if (index >= 0) this.approvedWaiters.splice(index, 1);
        reject(new Error("Approval wait aborted"));
      };
      const entry = {
        resolve: () => {
          signal?.removeEventListener("abort", onAbort);
          resolve();
        },
        reject: (error: Error) => {
          signal?.removeEventListener("abort", onAbort);
          reject(error);
        },
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      this.approvedWaiters.push(entry);
    });
  }

  sendPing(): void {
    if (this.closed) return;
    this.sendFrame(
      FRAME_TYPES.CONTROL,
      CONTROL_STREAM_ID,
      textEncoder.encode(JSON.stringify({ type: "ping" })),
    );
  }

  async request(options: {
    method: string;
    path: string;
    headers?: Record<string, string[]>;
    body?: Uint8Array | string;
    signal?: AbortSignal;
  }): Promise<RelayHttpResponse> {
    const stream = this.openStream(options.signal);
    const bodyBytes =
      typeof options.body === "string"
        ? textEncoder.encode(options.body)
        : options.body;

    const head: RequestHead = {
      method: options.method.toUpperCase(),
      path: options.path.startsWith("/") ? options.path : `/${options.path}`,
      headers: options.headers ?? {},
    };

    const responseDone = new Promise<RelayHttpResponse>((resolve, reject) => {
      stream.onEnd = () => {
        const headResult = stream.responseHead;
        if (!headResult) {
          reject(new Error("Stream ended before response headers arrived"));
          return;
        }
        resolve({
          status: headResult.status,
          headers: headResult.headers,
          body: concatBytes(...stream.chunks),
        });
      };
      stream.onError = (error) => reject(error);
    });

    try {
      this.sendFrame(
        FRAME_TYPES.REQUEST,
        stream.id,
        textEncoder.encode(JSON.stringify(head)),
      );
      if (bodyBytes && bodyBytes.length > 0) {
        await this.sendBodyChunks(stream, bodyBytes, options.signal);
      }
      if (!stream.finished && !this.closed) {
        this.sendFrame(FRAME_TYPES.END, stream.id, EMPTY_BYTES);
      }
    } catch (error) {
      this.streams.delete(stream.id);
      throw error;
    }

    return await responseDone;
  }

  async requestJson<T>(options: {
    method: string;
    path: string;
    body?: unknown;
    headers?: Record<string, string[]>;
    signal?: AbortSignal;
  }): Promise<T> {
    const headers: Record<string, string[]> = {
      Accept: ["application/json"],
      ...options.headers,
    };
    let encodedBody: string | undefined;
    if (options.body !== undefined) {
      headers["Content-Type"] = ["application/json"];
      encodedBody = JSON.stringify(options.body);
    }

    const response = await this.request({
      method: options.method,
      path: options.path,
      headers,
      body: encodedBody,
      signal: options.signal,
    });

    const text =
      response.body.length > 0 ? textDecoder.decode(response.body) : "";
    if (response.status < 200 || response.status >= 300) {
      let code = `HTTP_${response.status}`;
      let message = text || `HTTP ${response.status}`;
      if (text) {
        try {
          const parsed = JSON.parse(text) as {
            error?: { code?: string; message?: string };
          };
          if (parsed?.error?.code) code = parsed.error.code;
          if (parsed?.error?.message) message = parsed.error.message;
        } catch {
          // Keep raw message fallback.
        }
      }
      throw new RelayHttpError(response.status, code, message);
    }

    if (!text) {
      return undefined as T;
    }
    return JSON.parse(text) as T;
  }

  async openEventStream(options: {
    path: string;
    onEvent: (event: RelaySseEvent) => void;
    signal?: AbortSignal;
  }): Promise<RelayStreamSubscription> {
    const stream = this.openStream(options.signal);
    const sseDecoder = new TextDecoder("utf-8");
    let buffer = "";

    const flushEvents = (final: boolean) => {
      buffer = buffer.replace(/\r\n/gu, "\n");
      let boundary = buffer.indexOf("\n\n");
      while (boundary >= 0) {
        const block = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        const parsed = parseSseBlock(block);
        if (parsed) {
          options.onEvent(parsed);
        }
        boundary = buffer.indexOf("\n\n");
      }
      if (final && buffer.trim()) {
        const parsed = parseSseBlock(buffer);
        buffer = "";
        if (parsed) {
          options.onEvent(parsed);
        }
      }
    };

    // Frames in the same burst can arrive before the opening await resumes.
    // Validate before dispatch and keep the first failure until handoff.
    let accepted = false;
    let openingError: Error | undefined;
    const ready = new Promise<void>((resolve) => {
      stream.onHead = (head) => {
        openingError = eventStreamResponseError(head);
        accepted = !openingError;
        resolve();
      };
      stream.onError = (error) => {
        openingError ??= error;
        resolve();
      };
      stream.onEnd = resolve;
    });
    stream.onData = (chunk) => {
      if (!accepted) return;
      buffer += sseDecoder.decode(chunk, { stream: true });
      flushEvents(false);
    };

    const head: RequestHead = {
      method: "GET",
      path: options.path.startsWith("/") ? options.path : `/${options.path}`,
      headers: { Accept: ["text/event-stream"] },
    };

    let requested = false;
    try {
      this.sendFrame(
        FRAME_TYPES.REQUEST,
        stream.id,
        textEncoder.encode(JSON.stringify(head)),
      );
      requested = true;
      if (!stream.finished) {
        this.sendFrame(FRAME_TYPES.END, stream.id, EMPTY_BYTES);
      }
      await ready;
      if (openingError) throw openingError;
      if (!accepted) {
        throw new Error("Stream ended before response headers arrived");
      }
    } catch (error) {
      if (!stream.finished) {
        this.finishStream(stream);
        if (requested) this.resetStream(stream.id, "CANCELED");
      }
      throw openingError ?? error;
    }

    let resolveDone!: () => void;
    const done = new Promise<void>((resolve, reject) => {
      resolveDone = resolve;
      stream.onError = reject;
      stream.onEnd = () => {
        buffer += sseDecoder.decode();
        flushEvents(true);
        resolve();
      };
    });
    // A caller can see isEnded() and skip done if cancellation wins the
    // next microtask. Observe that rejection but return the original promise.
    void done.catch(() => undefined);
    if (stream.finished) stream.onEnd?.();

    return {
      close: () => {
        if (!stream.finished) {
          this.finishStream(stream);
          this.resetStream(stream.id, "CANCELED");
          resolveDone();
        }
      },
      done,
      isEnded: () => stream.finished,
    };
  }

  disconnect(): void {
    const error = new RelaySessionClosedError("Disconnected by user");
    if (!this.closed && this.socket.readyState === WS_OPEN) {
      try {
        this.socket.close(SESSION_CLOSE_CODES.NORMAL, "disconnect");
      } catch {
        // Ignore close errors during explicit disconnect.
      }
    }
    this.terminate(error);
  }

  private openStream(signal?: AbortSignal): PendingStream {
    if (this.closed) {
      throw this.closeError ?? new RelaySessionClosedError();
    }
    if (this.streams.size >= MAX_OPEN_STREAMS) {
      throw new RelayStreamResetError("TOO_MANY_STREAMS");
    }
    if (signal?.aborted) {
      throw new Error("Request aborted");
    }

    const id = this.nextStreamId;
    this.nextStreamId += 2;

    const stream: PendingStream = {
      id,
      responseHead: null,
      chunks: [],
      sendWindow: STREAM_WINDOW_BYTES,
      windowWaiters: [],
      finished: false,
    };
    this.streams.set(id, stream);

    if (signal) {
      const onAbort = () => {
        if (stream.finished) return;
        this.failStream(stream, new Error("Request aborted"));
        this.resetStream(id, "CANCELED");
      };
      signal.addEventListener("abort", onAbort, { once: true });
      stream.removeAbortListener = () =>
        signal.removeEventListener("abort", onAbort);
    }
    return stream;
  }

  private async sendBodyChunks(
    stream: PendingStream,
    body: Uint8Array,
    signal?: AbortSignal,
  ): Promise<void> {
    let offset = 0;
    while (offset < body.length) {
      if (this.closed) {
        throw this.closeError ?? new RelaySessionClosedError();
      }
      if (signal?.aborted || stream.finished) {
        throw new Error("Request aborted");
      }
      while (stream.sendWindow <= 0 && !stream.finished && !this.closed) {
        await new Promise<void>((resolve) => {
          stream.windowWaiters.push(resolve);
        });
      }
      if (this.closed || stream.finished) {
        throw this.closeError ?? new RelaySessionClosedError();
      }
      const chunkLen = Math.min(
        DATA_CHUNK_BYTES,
        stream.sendWindow,
        body.length - offset,
      );
      const slice = body.subarray(offset, offset + chunkLen);
      stream.sendWindow -= chunkLen;
      this.sendFrame(FRAME_TYPES.DATA, stream.id, slice);
      offset += chunkLen;
    }
  }

  private sendFrame(
    kind: FrameType,
    streamId: number,
    payload: Uint8Array,
  ): void {
    if (this.closed) {
      throw this.closeError ?? new RelaySessionClosedError();
    }
    const plaintext = encodeFrame(kind, streamId, payload);
    const ciphertext = this.sendCipher.encryptWithAd(EMPTY_BYTES, plaintext);
    this.socket.send(ciphertext);
  }

  private resetStream(streamId: number, code: string): void {
    if (this.closed) return;
    try {
      this.sendFrame(
        FRAME_TYPES.RESET,
        streamId,
        textEncoder.encode(JSON.stringify({ code })),
      );
    } catch {
      // Ignore reset send failure when closing.
    }
  }

  private handleSocketMessage(data: unknown): void {
    if (this.closed) return;
    if (data instanceof Uint8Array) {
      this.processEncryptedFrame(data);
      return;
    }
    if (ArrayBuffer.isView(data)) {
      this.processEncryptedFrame(
        new Uint8Array(data.buffer, data.byteOffset, data.byteLength),
      );
      return;
    }
    if (data instanceof ArrayBuffer) {
      this.processEncryptedFrame(new Uint8Array(data));
      return;
    }
    if (typeof Blob !== "undefined" && data instanceof Blob) {
      this.inboundChain = this.inboundChain.then(async () => {
        if (this.closed) return;
        const buf = await data.arrayBuffer();
        this.processEncryptedFrame(new Uint8Array(buf));
      });
    }
  }

  private processEncryptedFrame(ciphertext: Uint8Array): void {
    if (this.closed) return;
    try {
      if (ciphertext.length > MAX_MESSAGE_BYTES) {
        throw new RelayCloseError(
          RELAY_CLOSE_CODES.TOO_LARGE,
          "Encrypted frame exceeds limit",
        );
      }
      const plaintext = this.recvCipher.decryptWithAd(EMPTY_BYTES, ciphertext);
      const frame = decodeFrame(plaintext);
      this.handleFrame(frame);
    } catch (error) {
      const err = error instanceof Error ? error : new Error(String(error));
      this.terminate(err);
    }
  }

  private handleFrame(frame: MuxFrame): void {
    if (frame.streamId === CONTROL_STREAM_ID) {
      if (frame.kind !== FRAME_TYPES.CONTROL) {
        throw new Error("Non-control frame arrived on control stream 0");
      }
      const message = JSON.parse(
        textDecoder.decode(frame.payload),
      ) as ControlMessage;
      if (message.type === "ping") {
        this.sendFrame(
          FRAME_TYPES.CONTROL,
          CONTROL_STREAM_ID,
          textEncoder.encode(JSON.stringify({ type: "pong" })),
        );
      } else if (message.type === "pong") {
        const now = Date.now();
        this.lastPongAtMs = now;
        this.onPong?.(now);
      } else if (message.type === "approved") {
        this.markApproved();
      }
      return;
    }

    const stream = this.streams.get(frame.streamId);
    if (!stream) return;

    switch (frame.kind) {
      case FRAME_TYPES.RESPONSE: {
        const head = JSON.parse(
          textDecoder.decode(frame.payload),
        ) as ResponseHead;
        stream.responseHead = head;
        stream.onHead?.(head);
        stream.onHead = undefined;
        break;
      }
      case FRAME_TYPES.DATA: {
        if (stream.onData) {
          stream.onData(frame.payload);
        } else {
          stream.chunks.push(frame.payload.slice());
        }
        break;
      }
      case FRAME_TYPES.END: {
        this.finishStream(stream);
        stream.onEnd?.();
        break;
      }
      case FRAME_TYPES.RESET: {
        let code = "RESET";
        try {
          const parsed = JSON.parse(textDecoder.decode(frame.payload)) as {
            code?: string;
          };
          if (parsed.code?.trim()) {
            code = parsed.code.trim();
          }
        } catch {
          // Keep default RESET code.
        }
        this.failStream(stream, new RelayStreamResetError(code));
        break;
      }
      case FRAME_TYPES.WINDOW: {
        const increment = decodeWindowIncrement(frame.payload);
        stream.sendWindow += increment;
        const waiters = stream.windowWaiters.splice(0);
        for (const wake of waiters) wake();
        break;
      }
      default:
        break;
    }
  }

  private markApproved(): void {
    const wasPending = this.pending;
    this.pending = false;
    this.confirmationCode = "";
    const waiters = this.approvedWaiters.splice(0);
    for (const waiter of waiters) {
      waiter.resolve();
    }
    if (wasPending) {
      this.onApproved?.();
    }
  }

  private finishStream(stream: PendingStream): void {
    stream.finished = true;
    this.streams.delete(stream.id);
    stream.removeAbortListener?.();
  }

  private failStream(stream: PendingStream, error: Error): void {
    if (stream.finished) return;
    this.finishStream(stream);
    const waiters = stream.windowWaiters.splice(0);
    for (const wake of waiters) wake();
    stream.onError?.(error);
  }

  private terminate(error: Error): void {
    if (this.closed) return;
    this.closed = true;
    this.closeError = error;

    if (this.keepaliveTimer !== null) {
      clearInterval(this.keepaliveTimer);
      this.keepaliveTimer = null;
    }

    this.sendCipher.destroy();
    this.recvCipher.destroy();
    zeroKeyPair(this.clientKeyPair);

    const activeStreams = [...this.streams.values()];
    this.streams.clear();
    for (const stream of activeStreams) {
      this.failStream(stream, error);
    }

    const waiters = this.approvedWaiters.splice(0);
    for (const waiter of waiters) {
      waiter.reject(error);
    }

    this.socket.onmessage = null;
    this.socket.onerror = null;
    this.socket.onclose = null;
    this.onClose?.(error);
  }
}

function eventStreamResponseError(
  head: ResponseHead | null,
): RelayHttpError | undefined {
  if (!head || !Number.isInteger(head.status)) {
    return new RelayHttpError(
      0,
      "INVALID_EVENT_STREAM",
      "Invalid event stream response",
    );
  }
  if (head.status < 200 || head.status >= 300) {
    return new RelayHttpError(
      head.status,
      `HTTP_${head.status}`,
      `Event stream refused with HTTP ${head.status}`,
    );
  }
  if (!hasEventStreamContentType(head.headers)) {
    return new RelayHttpError(
      head.status,
      "INVALID_EVENT_STREAM",
      "Event stream did not return text/event-stream",
    );
  }
}

function hasEventStreamContentType(
  headers: Record<string, string[]> | undefined,
): boolean {
  if (!headers || typeof headers !== "object") return false;
  for (const [name, values] of Object.entries(headers)) {
    if (name.toLowerCase() !== "content-type") continue;
    const list = Array.isArray(values) ? values : [String(values)];
    if (
      list.some(
        (value) =>
          typeof value === "string" &&
          value.split(";", 1)[0]?.trim().toLowerCase() === "text/event-stream",
      )
    ) {
      return true;
    }
  }
  return false;
}

function defaultWebSocketFactory(url: string): BinaryWebSocket {
  return new WebSocket(url) as unknown as BinaryWebSocket;
}

function isAllowedOnHttpsPage(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    const protocol = parsed.protocol.toLowerCase();
    if (protocol === "wss:" || protocol === "https:") return true;
    const host = parsed.hostname.toLowerCase();
    return host === "localhost" || host === "127.0.0.1" || host === "::1";
  } catch {
    return false;
  }
}

function waitForSocketOpen(
  socket: BinaryWebSocket,
  reader: BinaryMessageReader,
  timeoutMs: number,
): Promise<void> {
  socket.onmessage = (event) => {
    reader.pushEvent(event.data);
  };

  if (socket.readyState === WS_OPEN) {
    socket.onclose = (event) => {
      const code = typeof event?.code === "number" ? event.code : 1006;
      const reason = typeof event?.reason === "string" ? event.reason : "";
      reader.fail(new RelayCloseError(code, reason));
    };
    socket.onerror = () => {
      reader.fail(new Error("WebSocket error during handshake"));
    };
    return Promise.resolve();
  }

  return new Promise<void>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error("Timed out connecting to relay WebSocket"));
    }, timeoutMs);

    socket.onopen = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    };
    socket.onerror = () => {
      const err = new Error("WebSocket connection failed");
      reader.fail(err);
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    };
    socket.onclose = (event) => {
      const code = typeof event?.code === "number" ? event.code : 1006;
      const reason = typeof event?.reason === "string" ? event.reason : "";
      const err = new RelayCloseError(code, reason);
      reader.fail(err);
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    };
  });
}

function parseSseBlock(block: string): RelaySseEvent | null {
  let eventName = "message";
  let id: string | undefined;
  const dataLines: string[] = [];

  for (const rawLine of block.split("\n")) {
    if (!rawLine || rawLine.startsWith(":")) continue;
    const colon = rawLine.indexOf(":");
    const field = colon >= 0 ? rawLine.slice(0, colon) : rawLine;
    let value = colon >= 0 ? rawLine.slice(colon + 1) : "";
    if (value.startsWith(" ")) value = value.slice(1);

    if (field === "event") {
      eventName = value;
    } else if (field === "data") {
      dataLines.push(value);
    } else if (field === "id") {
      id = value;
    }
  }

  if (dataLines.length === 0) return null;
  return {
    event: eventName,
    data: dataLines.join("\n"),
    ...(id !== undefined ? { id } : {}),
  };
}
