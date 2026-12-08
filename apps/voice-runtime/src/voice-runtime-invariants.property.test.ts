import { createHmac } from "node:crypto";
import { EventEmitter } from "node:events";
import type { IncomingMessage, Server } from "node:http";
import { createConnection } from "node:net";
import { Duplex } from "node:stream";
import type { JsonLogger } from "@linger/service-kit/node";
import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import WebSocket, { type WebSocketServer } from "ws";

const livekitMock = await vi.hoisted(async () => {
  const { EventEmitter: NodeEventEmitter } = await import("node:events");
  const { ReadableStream: WebReadableStream } = await import("node:stream/web");

  interface MockAudioStreamRecord {
    readonly stream: InstanceType<
      typeof WebReadableStream<{ data: Int16Array }>
    >;
    readonly track: MockRemoteAudioTrack;
    controller?: ReadableStreamDefaultController<{ data: Int16Array }>;
    cancelCalls: number;
    lockedCancelErrors: unknown[];
  }

  class MockRemoteAudioTrack {
    closeAudioStreamsCalls = 0;
    closeAudioStreams() {
      this.closeAudioStreamsCalls += 1;
    }
  }

  class MockAudioFrame {
    constructor(
      readonly data: Int16Array,
      readonly sampleRate: number,
      readonly numChannels: number,
      readonly samplesPerChannel: number,
    ) {}
  }

  class MockAudioSource {
    queuedDuration = 0;
    closed = false;
    async captureFrame(_frame: MockAudioFrame) {}
    async close() {
      this.closed = true;
    }
  }

  class MockLocalAudioTrack {
    closed = false;
    constructor(
      readonly name: string,
      readonly source: MockAudioSource,
    ) {}
    static createAudioTrack(name: string, source: MockAudioSource) {
      const track = new MockLocalAudioTrack(name, source);
      state.localTracks.push(track);
      return track;
    }
    async close() {
      this.closed = true;
    }
  }

  class MockTrackPublishOptions {
    constructor(readonly options: Record<string, unknown>) {}
  }

  class MockRoom extends NodeEventEmitter {
    remoteParticipants = new Map();
    disconnected = false;
    unpublishedSids: string[] = [];
    localParticipant = {
      publishTrack: async () => {
        if (state.onPublishTrack) {
          return await state.onPublishTrack(this);
        }
        return { sid: "TR_LOCAL_1" };
      },
      unpublishTrack: async (sid: string) => {
        this.unpublishedSids.push(sid);
      },
      publishData: async () => undefined,
    };
    constructor() {
      super();
      state.rooms.push(this);
    }
    async connect() {
      if (state.onConnect) {
        await state.onConnect(this);
      }
    }
    async disconnect() {
      this.disconnected = true;
    }
  }

  class MockAudioStream extends WebReadableStream<{ data: Int16Array }> {
    constructor(track: MockRemoteAudioTrack) {
      let record!: MockAudioStreamRecord;
      super({
        start(controller) {
          record = {
            stream: undefined as unknown as InstanceType<
              typeof WebReadableStream<{ data: Int16Array }>
            >,
            track,
            controller,
            cancelCalls: 0,
            lockedCancelErrors: [],
          };
        },
        cancel() {
          record.cancelCalls += 1;
        },
      });
      Object.defineProperty(record, "stream", { value: this });
      state.audioStreams.push(record);
    }

    override cancel(reason?: unknown): Promise<void> {
      const record = state.audioStreams.find((entry) => entry.stream === this);
      return super.cancel(reason).catch((error: unknown) => {
        record?.lockedCancelErrors.push(error);
        throw error;
      });
    }
  }

  const state: {
    rooms: MockRoom[];
    localTracks: MockLocalAudioTrack[];
    audioStreams: MockAudioStreamRecord[];
    onConnect?: (room: MockRoom) => Promise<void> | void;
    onPublishTrack?: (room: MockRoom) => Promise<{ sid: string }>;
    reset: () => void;
  } = {
    rooms: [],
    localTracks: [],
    audioStreams: [],
    reset() {
      this.rooms.length = 0;
      this.localTracks.length = 0;
      this.audioStreams.length = 0;
      this.onConnect = undefined;
      this.onPublishTrack = undefined;
    },
  };

  return {
    state,
    MockAudioFrame,
    MockAudioSource,
    MockAudioStream,
    MockLocalAudioTrack,
    MockRemoteAudioTrack,
    MockRoom,
    MockTrackPublishOptions,
  };
});

const serverCapture = vi.hoisted(() => ({
  lastHttpServer: undefined as Server | undefined,
  lastWsServer: undefined as WebSocketServer | undefined,
}));

vi.mock("@livekit/rtc-node", () => ({
  AudioFrame: livekitMock.MockAudioFrame,
  AudioSource: livekitMock.MockAudioSource,
  AudioStream: livekitMock.MockAudioStream,
  LocalAudioTrack: livekitMock.MockLocalAudioTrack,
  RemoteAudioTrack: livekitMock.MockRemoteAudioTrack,
  Room: livekitMock.MockRoom,
  RoomEvent: {
    TrackPublished: "trackPublished",
    TrackSubscribed: "trackSubscribed",
    DataReceived: "dataReceived",
    Disconnected: "disconnected",
  },
  TrackPublishOptions: livekitMock.MockTrackPublishOptions,
  TrackSource: {
    SOURCE_MICROPHONE: 2,
  },
}));

vi.mock("node:http", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:http")>();
  return {
    ...actual,
    createServer: (...args: Parameters<typeof actual.createServer>) => {
      const created = actual.createServer(...args);
      serverCapture.lastHttpServer = created;
      return created;
    },
  };
});

vi.mock("ws", async (importOriginal) => {
  const actual = await importOriginal<typeof import("ws")>();
  class TrackedWebSocketServer extends actual.WebSocketServer {
    constructor(...args: ConstructorParameters<typeof actual.WebSocketServer>) {
      super(...args);
      serverCapture.lastWsServer = this;
    }
  }
  return {
    ...actual,
    WebSocketServer: TrackedWebSocketServer,
  };
});

import type { ASREvent } from "./asr.js";
import {
  bridgeSampleRate,
  verifyGrant,
  VoiceBridge,
  type BridgeMedia,
  type BridgeMediaHandlers,
} from "./bridge.js";
import { connectLiveKitMedia } from "./bridge-livekit.js";
import { startBridgeServer, voiceBridgePath } from "./bridge-server.js";
import { loadBridgeConfig, loadCompanionConfig, loadConfig } from "./config.js";
import { LocalASRProvider } from "./local-asr.js";
import {
  createLocalTtsStreamer,
  createLocalTtsSynthesizer,
  decodeWavToMonoPcm16,
} from "./local-tts.js";
import type {
  SpeechActivity,
  SpeechActivityDetector,
} from "./voice-activity.js";
import { VoiceFailure } from "./voice-failure.js";

const cleanups: Array<() => Promise<unknown>> = [];

afterEach(async () => {
  livekitMock.state.reset();
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
});

const silentLogger: JsonLogger = {
  log() {},
  child() {
    return silentLogger;
  },
};

const DEV_LIVEKIT_KEY = "devkey";
const DEV_LIVEKIT_SECRET = "devsecret-livekit-voice-local-only-32-bytes";

class ThresholdVad implements SpeechActivityDetector {
  private readonly windowSize = 512;
  private pending = new Int16Array(512);
  private pendingLen = 0;
  private throughSample = 0;

  async pushPCM(frame: Int16Array): Promise<SpeechActivity[]> {
    const out: SpeechActivity[] = [];
    let offset = 0;
    while (offset < frame.length) {
      const take = Math.min(
        frame.length - offset,
        this.windowSize - this.pendingLen,
      );
      this.pending.set(frame.subarray(offset, offset + take), this.pendingLen);
      this.pendingLen += take;
      offset += take;
      if (this.pendingLen < this.windowSize) continue;
      let peak = 0;
      for (let i = 0; i < this.windowSize; i += 1) {
        const abs = Math.abs(this.pending[i]!);
        if (abs > peak) peak = abs;
      }
      this.throughSample += this.windowSize;
      out.push({
        throughSample: this.throughSample,
        speech: peak >= 1_000,
        levelDb: peak >= 1_000 ? -12 : -80,
      });
      this.pendingLen = 0;
    }
    return out;
  }

  close(): void {}
}

function makeTonePcm(windows: number, amplitude: number): Int16Array {
  const arr = new Int16Array(windows * 512);
  if (amplitude !== 0) {
    arr.fill(amplitude);
  }
  return arr;
}

function signGrant(
  voiceSessionId: string,
  apiKey: string,
  apiSecret: string,
  options: {
    readonly generation?: number;
    readonly expSeconds?: number;
    readonly nbfSeconds?: number;
    readonly purpose?: string;
    readonly phoneId?: string;
    readonly alg?: string;
    readonly extraClaims?: Record<string, unknown>;
    readonly rawPayloadJson?: string;
  } = {},
): string {
  const headerB64 = Buffer.from(
    JSON.stringify({ alg: options.alg ?? "HS256", typ: "JWT" }),
  ).toString("base64url");
  const nowSec = Math.floor(Date.now() / 1_000);
  const claims: Record<string, unknown> = {
    iss: apiKey,
    sub: `publisher-${voiceSessionId}`,
    exp: options.expSeconds ?? nowSec + 600,
    ...(options.nbfSeconds !== undefined ? { nbf: options.nbfSeconds } : {}),
    video: { room: `voice-${voiceSessionId}`, roomJoin: true },
    attributes: {
      "linger.voice_generation": String(options.generation ?? 1),
      ...(options.purpose ? { "linger.voice_purpose": options.purpose } : {}),
      ...(options.phoneId ? { "linger.voice_phone_id": options.phoneId } : {}),
    },
    ...(options.extraClaims ?? {}),
  };
  const payloadJson = options.rawPayloadJson ?? JSON.stringify(claims);
  const payloadB64 = Buffer.from(payloadJson, "utf8").toString("base64url");
  const sig = createHmac("sha256", apiSecret)
    .update(`${headerB64}.${payloadB64}`)
    .digest("base64url");
  return `${headerB64}.${payloadB64}.${sig}`;
}

class MockWebSocket extends EventEmitter {
  readyState: number = WebSocket.OPEN;
  bufferedAmount = 0;
  terminated = false;
  failNextSend?: Error;
  readonly sentText: string[] = [];
  closeInfo?: { code?: number; reason?: string };

  send(
    data: unknown,
    optionsOrCb?: unknown,
    maybeCb?: (error?: Error) => void,
  ) {
    const cb = typeof optionsOrCb === "function" ? optionsOrCb : maybeCb;
    if (typeof data === "string") {
      this.sentText.push(data);
    }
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

  close(code?: number, reason?: string) {
    if (this.readyState === WebSocket.CLOSED) return;
    this.closeInfo = { code, reason };
    this.readyState = WebSocket.CLOSED;
    this.emit("close", code ?? 1000, Buffer.from(reason ?? ""));
  }

  terminate() {
    this.terminated = true;
    if (this.readyState === WebSocket.CLOSED) return;
    this.readyState = WebSocket.CLOSED;
    this.emit("close", 1006, Buffer.alloc(0));
  }
}

function encodeAudioFrame(seq: number, samples = 480): Buffer {
  const buf = Buffer.alloc(4 + samples * 2);
  buf.writeUInt32BE(seq, 0);
  return buf;
}

function buildCustomWav(options: {
  readonly audioFormat: number;
  readonly numChannels: number;
  readonly sampleRate: number;
  readonly bitsPerSample: number;
  readonly dataBytes: Buffer;
  readonly extraJunkChunks?: number;
}): Buffer {
  const junkCount = options.extraJunkChunks ?? 0;
  const junks = Buffer.alloc(junkCount * 8);
  for (let i = 0; i < junkCount; i += 1) {
    junks.write("JUNK", i * 8, 4, "ascii");
    junks.writeUInt32LE(0, i * 8 + 4);
  }
  const fmt = Buffer.alloc(24);
  fmt.write("fmt ", 0, 4, "ascii");
  fmt.writeUInt32LE(16, 4);
  fmt.writeUInt16LE(options.audioFormat, 8);
  fmt.writeUInt16LE(options.numChannels, 10);
  fmt.writeUInt32LE(options.sampleRate, 12);
  fmt.writeUInt32LE(
    options.sampleRate * options.numChannels * (options.bitsPerSample / 8),
    16,
  );
  fmt.writeUInt16LE(options.numChannels * (options.bitsPerSample / 8), 20);
  fmt.writeUInt16LE(options.bitsPerSample, 22);

  const dataHeader = Buffer.alloc(8);
  dataHeader.write("data", 0, 4, "ascii");
  dataHeader.writeUInt32LE(options.dataBytes.byteLength, 4);

  const body = Buffer.concat([junks, fmt, dataHeader, options.dataBytes]);
  const riff = Buffer.alloc(12);
  riff.write("RIFF", 0, 4, "ascii");
  riff.writeUInt32LE(4 + body.byteLength, 4);
  riff.write("WAVE", 8, 4, "ascii");
  return Buffer.concat([riff, body]);
}

describe("voice-runtime core property invariants (cd714400d, f76103b7a, f055ff19a, 9738764a2)", () => {
  describe("local-asr-bounded-pending-finals-backlog (cd714400d)", () => {
    it("enforces maxPendingFinals and maxPendingFinalBytes caps, fails with recoverable local_asr_backlog, and cancels queued entries on close", async () => {
      await fc.assert(
        fc.asyncProperty(
          fc.integer({ min: 1, max: 3 }),
          fc.integer({ min: 1, max: 5 }),
          fc.constantFrom(
            "count_cap" as const,
            "bytes_cap" as const,
            "early_close" as const,
          ),
          async (maxPendingFinals, segmentCount, mode) => {
            // Each segment: 4 windows speech (2048 samples) + 4 windows silence (2048 samples) = 4096 samples => 8236 WAV bytes
            const singleSegWavBytes = 44 + 4096 * 2;
            const maxPendingFinalBytes =
              mode === "bytes_cap"
                ? singleSegWavBytes + 100
                : singleSegWavBytes * 20;

            const resolvers: Array<() => void> = [];
            let startedTranscriptions = 0;

            const provider = new LocalASRProvider({
              mode: "hardware_control",
              segmentCloseMs: 128, // 4 windows = 2048 samples = 128ms
              preRollMs: 0,
              partialIntervalMs: 60_000,
              maxPendingFinals,
              maxPendingFinalBytes,
              createVad: async () => new ThresholdVad(),
              transcribe: async (input) => {
                startedTranscriptions += 1;
                return await new Promise((resolve, reject) => {
                  const onAbort = () =>
                    reject(input.signal.reason ?? new Error("aborted"));
                  if (input.signal.aborted) {
                    onAbort();
                    return;
                  }
                  input.signal.addEventListener("abort", onAbort, {
                    once: true,
                  });
                  resolvers.push(() => {
                    input.signal.removeEventListener("abort", onAbort);
                    resolve({ text: `seg-${startedTranscriptions}` });
                  });
                });
              },
            });

            const stream = await provider.open(new AbortController().signal);
            const readingError = (async () => {
              try {
                for await (const _ev of stream.events()) {
                  // drain
                }
                return undefined;
              } catch (err) {
                return err;
              }
            })();

            const effectiveCap =
              mode === "bytes_cap"
                ? Math.min(maxPendingFinals, 1)
                : maxPendingFinals;
            let sendError: unknown;

            for (let s = 0; s < segmentCount; s += 1) {
              try {
                await stream.sendPCM(makeTonePcm(4, 8_000));
                await stream.sendPCM(makeTonePcm(4, 0));
              } catch (err) {
                sendError = err;
                break;
              }
            }

            if (segmentCount > effectiveCap) {
              const err = sendError ?? (await readingError);
              expect(err).toBeInstanceOf(VoiceFailure);
              expect((err as VoiceFailure).code).toBe("local_asr_backlog");
              expect((err as VoiceFailure).recoverable).toBe(true);
              await stream.close();
              // Cancelled entries must never start transcribing beyond the first in-flight one.
              expect(startedTranscriptions).toBeLessThanOrEqual(1);
            } else if (mode === "early_close") {
              await stream.close();
              await readingError;
              // Closing immediately cancels all queued pending entries without running them.
              expect(startedTranscriptions).toBeLessThanOrEqual(1);
            } else {
              const finishing = stream.finish();
              // Drain each deferred transcription serially.
              for (let i = 0; i < segmentCount + 2; i += 1) {
                await new Promise((r) => setTimeout(r, 0));
                while (resolvers.length > 0) {
                  resolvers.shift()!();
                }
              }
              await finishing;
              expect(await readingError).toBeUndefined();
              await stream.close();
              expect(startedTranscriptions).toBe(segmentCount);
            }
          },
        ),
        { numRuns: 35 },
      );
    });
  });

  describe("local-asr-silence-progress-coalescing-and-monotonicity (cd714400d)", () => {
    it("coalesces consecutive silence ticks into a monotonic progress slot that never overtakes pending finals or turn-ends", async () => {
      const actionArb = fc.oneof(
        fc.record({
          kind: fc.constant("silence" as const),
          windows: fc.integer({ min: 4, max: 30 }),
        }),
        fc.record({
          kind: fc.constant("speech" as const),
          speechWindows: fc.integer({ min: 4, max: 10 }),
          pauseWindows: fc.integer({ min: 4, max: 12 }),
        }),
        fc.record({
          kind: fc.constant("finalize" as const),
        }),
      );

      await fc.assert(
        fc.asyncProperty(
          fc.array(actionArb, { minLength: 2, maxLength: 10 }),
          async (actions) => {
            let finalCounter = 0;
            const pendingResolvers: Array<() => void> = [];
            const provider = new LocalASRProvider({
              mode: "chat_dictation",
              segmentCloseMs: 128,
              turnEndMs: 256,
              preRollMs: 0,
              progressIntervalMs: 100,
              partialIntervalMs: 60_000,
              createVad: async () => new ThresholdVad(),
              transcribe: async () => {
                finalCounter += 1;
                const label = `word-${finalCounter}`;
                await new Promise<void>((resolve) => {
                  pendingResolvers.push(resolve);
                  setTimeout(resolve, 1);
                });
                return { text: label };
              },
            });

            const stream = await provider.open(new AbortController().signal);
            const events: ASREvent[] = [];
            const draining = (async () => {
              for await (const ev of stream.events()) events.push(ev);
            })();

            for (const act of actions) {
              if (act.kind === "silence") {
                await stream.sendPCM(makeTonePcm(act.windows, 0));
              } else if (act.kind === "speech") {
                await stream.sendPCM(makeTonePcm(act.speechWindows, 8_000));
                await stream.sendPCM(makeTonePcm(act.pauseWindows, 0));
              } else {
                await stream.finalize!();
              }
            }

            const finishPromise = stream.finish();
            while (pendingResolvers.length > 0) {
              pendingResolvers.shift()!();
            }
            await finishPromise;
            await draining;
            await stream.close();

            // Monotonicity: committedThroughMs never decreases and never overtakes subsequent final/turn-end.
            let maxCommittedMs = -1;
            let maxEndMs = -1;
            for (const ev of events) {
              if (ev.kind === "progress" || ev.kind === "final") {
                if (ev.committedThroughMs !== undefined) {
                  expect(ev.committedThroughMs).toBeGreaterThanOrEqual(
                    maxCommittedMs,
                  );
                  maxCommittedMs = ev.committedThroughMs;
                }
                expect(ev.endOffsetMs).toBeGreaterThanOrEqual(maxEndMs);
                maxEndMs = ev.endOffsetMs;
              } else if (
                ev.kind === "utterance_end" ||
                ev.kind === "finalization_ack"
              ) {
                expect(ev.endOffsetMs).toBeGreaterThanOrEqual(maxCommittedMs);
              }
            }
          },
        ),
        { numRuns: 30 },
      );

      // Explicit coalescing check: many silence ticks while a final is blocked collapse into <= 1 trailing progress event.
      let releaseFinal!: () => void;
      const provider = new LocalASRProvider({
        mode: "hardware_control",
        segmentCloseMs: 128,
        preRollMs: 0,
        progressIntervalMs: 64,
        partialIntervalMs: 60_000,
        createVad: async () => new ThresholdVad(),
        transcribe: async () =>
          await new Promise((resolve) => {
            releaseFinal = () => resolve({ text: "hello" });
          }),
      });
      const stream = await provider.open(new AbortController().signal);
      const events: ASREvent[] = [];
      const draining = (async () => {
        for await (const ev of stream.events()) events.push(ev);
      })();

      await stream.sendPCM(makeTonePcm(4, 8_000));
      await stream.sendPCM(makeTonePcm(4, 0));
      // Send 20 silence bursts while the final transcription is stalled.
      for (let i = 0; i < 20; i += 1) {
        await stream.sendPCM(makeTonePcm(4, 0));
      }
      await new Promise((r) => setTimeout(r, 0));
      releaseFinal();
      await stream.finish();
      await draining;
      await stream.close();

      const progressEvents = events.filter((e) => e.kind === "progress");
      // One coalesced progress event after the final (plus at most one final flush).
      expect(progressEvents.length).toBeLessThanOrEqual(2);
      const finalIdx = events.findIndex((e) => e.kind === "final");
      expect(finalIdx).toBeGreaterThanOrEqual(0);
      for (const p of progressEvents) {
        expect(p.committedThroughMs!).toBeGreaterThanOrEqual(
          events[finalIdx]!.endOffsetMs,
        );
      }
    });
  });

  describe("local-asr-per-request-transcribe-timeout (cd714400d)", () => {
    it("times out hung requests with recoverable local_asr_timeout, normalizes invalid timeouts, preserves caller aborts, and blocks 3xx redirects", async () => {
      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown) => unhandled.push(reason);
      process.on("unhandledRejection", onUnhandled);

      try {
        // 1. Hung request with short positive timeout -> recoverable local_asr_timeout
        await fc.assert(
          fc.asyncProperty(
            fc.integer({ min: 15, max: 35 }),
            async (timeoutMs) => {
              const provider = new LocalASRProvider({
                mode: "hardware_control",
                segmentCloseMs: 128,
                preRollMs: 0,
                partialIntervalMs: 60_000,
                transcribeTimeoutMs: timeoutMs,
                createVad: async () => new ThresholdVad(),
                transcribe: async () => await new Promise(() => {}), // hangs forever
              });
              const stream = await provider.open(new AbortController().signal);
              const reading = (async () => {
                for await (const _e of stream.events()) {
                  // drain
                }
              })();
              await stream.sendPCM(makeTonePcm(4, 8_000));
              await stream.sendPCM(makeTonePcm(4, 0));
              await expect(reading).rejects.toMatchObject({
                code: "local_asr_timeout",
                recoverable: true,
              });
              await stream.close();
            },
          ),
          { numRuns: 5 },
        );

        // 2. Non-positive/invalid transcribeTimeoutMs normalizes to default (never times out immediately)
        const invalidTimeoutArb = fc.constantFrom(
          0,
          -1,
          -500,
          Number.NaN,
          Number.POSITIVE_INFINITY,
          Number.NEGATIVE_INFINITY,
        );
        await fc.assert(
          fc.asyncProperty(invalidTimeoutArb, async (badTimeout) => {
            const provider = new LocalASRProvider({
              mode: "hardware_control",
              segmentCloseMs: 128,
              preRollMs: 0,
              partialIntervalMs: 60_000,
              transcribeTimeoutMs: badTimeout,
              createVad: async () => new ThresholdVad(),
              transcribe: async () => {
                await new Promise((r) => setTimeout(r, 2));
                return { text: "ok" };
              },
            });
            const stream = await provider.open(new AbortController().signal);
            const events: ASREvent[] = [];
            const reading = (async () => {
              for await (const ev of stream.events()) events.push(ev);
            })();
            await stream.sendPCM(makeTonePcm(4, 8_000));
            await stream.sendPCM(makeTonePcm(4, 0));
            await stream.finish();
            await reading;
            await stream.close();
            expect(
              events.some((e) => e.kind === "final" && e.text === "ok"),
            ).toBe(true);
          }),
          { numRuns: 10 },
        );

        // 3. Caller abort propagates caller abort instead of local_asr_timeout
        const callerAbortController = new AbortController();
        const callerReason = new Error("caller-cancelled-asr");
        const abortProvider = new LocalASRProvider({
          mode: "hardware_control",
          segmentCloseMs: 128,
          preRollMs: 0,
          partialIntervalMs: 60_000,
          transcribeTimeoutMs: 5_000,
          createVad: async () => new ThresholdVad(),
          transcribe: async (input) =>
            await new Promise((_resolve, reject) => {
              input.signal.addEventListener("abort", () =>
                reject(input.signal.reason ?? new Error("aborted")),
              );
            }),
        });
        const abortStream = await abortProvider.open(
          callerAbortController.signal,
        );
        const abortReading = (async () => {
          try {
            for await (const _e of abortStream.events()) {
              // drain
            }
            return undefined;
          } catch (err) {
            return err;
          }
        })();
        await abortStream.sendPCM(makeTonePcm(4, 8_000));
        await abortStream.sendPCM(makeTonePcm(4, 0));
        await new Promise((r) => setTimeout(r, 5));
        callerAbortController.abort(callerReason);
        const abortErr = await abortReading;
        expect(abortErr).toBe(callerReason);
        await abortStream.close();

        // 4. 3xx redirects blocked as local_asr_redirect_blocked for both relay and directUrl
        await fc.assert(
          fc.asyncProperty(
            fc.integer({ min: 300, max: 399 }),
            fc.boolean(),
            async (status, useRelay) => {
              const redirectFetch: typeof fetch = async () =>
                ({
                  status,
                  ok: false,
                  headers: new Headers({ location: "http://169.254.169.254/" }),
                  body: null,
                }) as unknown as Response;

              const provider = new LocalASRProvider({
                mode: "hardware_control",
                segmentCloseMs: 128,
                preRollMs: 0,
                partialIntervalMs: 60_000,
                createVad: async () => new ThresholdVad(),
                fetchImpl: redirectFetch,
                ...(useRelay
                  ? {
                      relay: {
                        url: "http://127.0.0.1:4319",
                        token: "tok",
                        tenantId: "t1",
                        ownerActorId: "a1",
                        computerId: "c1",
                      },
                    }
                  : { directUrl: "http://127.0.0.1:18771" }),
              });

              const stream = await provider.open(new AbortController().signal);
              const reading = (async () => {
                for await (const _e of stream.events()) {
                  // drain
                }
              })();
              await stream.sendPCM(makeTonePcm(4, 8_000));
              await stream.sendPCM(makeTonePcm(4, 0));
              await expect(reading).rejects.toMatchObject({
                code: "local_asr_redirect_blocked",
              });
              await stream.close();
            },
          ),
          { numRuns: 20 },
        );

        await new Promise((r) => setTimeout(r, 10));
        expect(unhandled).toEqual([]);
      } finally {
        process.off("unhandledRejection", onUnhandled);
      }
    });
  });

  describe("livekit-reply-audio-reader-cancellation-on-close (cd714400d)", () => {
    it("cancels and releases every reply stream reader, calls closeAudioStreams(), and suppresses post-close replyAudio callbacks", async () => {
      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown) => unhandled.push(reason);
      process.on("unhandledRejection", onUnhandled);

      try {
        await fc.assert(
          fc.asyncProperty(
            fc.integer({ min: 1, max: 3 }),
            fc.integer({ min: 0, max: 3 }),
            fc.integer({ min: 1, max: 3 }),
            fc.boolean(),
            async (trackCount, framesPerTrack, closeCalls, failOnPublish) => {
              livekitMock.state.reset();
              const sessionId = "vs_pbt_livekit";
              let closeStarted = false;
              let framesBeforeClose = 0;
              let framesAfterClose = 0;
              const subscribedTracks: InstanceType<
                typeof livekitMock.MockRemoteAudioTrack
              >[] = [];

              if (failOnPublish) {
                livekitMock.state.onPublishTrack = async (room) => {
                  for (let t = 0; t < trackCount; t += 1) {
                    const track = new livekitMock.MockRemoteAudioTrack();
                    subscribedTracks.push(track);
                    room.emit(
                      "trackSubscribed",
                      track,
                      { name: "linger-live-reply" },
                      { identity: "agent-live" },
                    );
                  }
                  await vi.waitFor(
                    () =>
                      expect(livekitMock.state.audioStreams.length).toBe(
                        trackCount,
                      ),
                    { interval: 5 },
                  );
                  throw new Error("publish failed during startup");
                };
              }

              const connectPromise = connectLiveKitMedia({
                url: "ws://127.0.0.1:17880",
                credential: signGrant(sessionId, "key", "secret", {
                  purpose: "chat_live",
                }),
                voiceSessionId: sessionId,
                purpose: "chat_live",
                handlers: {
                  replyAudio: () => {
                    if (closeStarted) framesAfterClose += 1;
                    else framesBeforeClose += 1;
                  },
                  liveEvent: () => undefined,
                  disconnected: () => undefined,
                },
              });

              if (failOnPublish) {
                await expect(connectPromise).rejects.toThrow(
                  "publish failed during startup",
                );
              } else {
                const media = await connectPromise;
                const room = livekitMock.state.rooms.at(-1)!;
                for (let t = 0; t < trackCount; t += 1) {
                  const track = new livekitMock.MockRemoteAudioTrack();
                  subscribedTracks.push(track);
                  room.emit(
                    "trackSubscribed",
                    track,
                    { name: "linger-live-reply" },
                    { identity: "agent-live" },
                  );
                }
                await vi.waitFor(
                  () =>
                    expect(livekitMock.state.audioStreams.length).toBe(
                      trackCount,
                    ),
                  { interval: 5 },
                );
                for (const rec of livekitMock.state.audioStreams) {
                  for (let f = 0; f < framesPerTrack; f += 1) {
                    rec.controller?.enqueue({
                      data: new Int16Array([f, -f]),
                    });
                  }
                }
                if (framesPerTrack > 0) {
                  await vi.waitFor(
                    () =>
                      expect(framesBeforeClose).toBe(
                        trackCount * framesPerTrack,
                      ),
                    { interval: 5 },
                  );
                }

                closeStarted = true;
                await Promise.all(
                  Array.from({ length: closeCalls }, () => media.close()),
                );

                // Post-close events must never trigger replyAudio or new streams.
                room.emit(
                  "trackSubscribed",
                  new livekitMock.MockRemoteAudioTrack(),
                  { name: "linger-live-reply" },
                  { identity: "agent-live" },
                );
              }

              for (const rec of livekitMock.state.audioStreams) {
                expect(rec.cancelCalls).toBeGreaterThanOrEqual(1);
                expect(rec.lockedCancelErrors).toEqual([]);
                expect(rec.stream.locked).toBe(false);
              }
              for (const track of subscribedTracks) {
                expect(track.closeAudioStreamsCalls).toBeGreaterThanOrEqual(1);
              }
              expect(framesAfterClose).toBe(0);
            },
          ),
          { numRuns: 25 },
        );

        expect(unhandled).toEqual([]);
      } finally {
        process.off("unhandledRejection", onUnhandled);
      }
    });
  });

  describe("voice-bridge-play-loop-and-socket-fault-resilience (f76103b7a)", () => {
    it("survives socket/send/play/stale-media faults without unhandled rejections and redacts secrets from every log", async () => {
      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown) => unhandled.push(reason);
      process.on("unhandledRejection", onUnhandled);

      try {
        const secretArb = fc
          .stringMatching(/^[A-Za-z0-9]{12,20}$/)
          .map((s) => `LKSEC_${s}`);
        const faultKindArb = fc.constantFrom(
          "socket_error" as const,
          "binary_send_fail" as const,
          "text_send_fail" as const,
          "active_capture_fail" as const,
          "stale_media_capture_fail" as const,
        );

        await fc.assert(
          fc.asyncProperty(
            secretArb,
            faultKindArb,
            async (apiSecret, faultKind) => {
              const apiKey = "k_bridge";
              const logged: unknown[] = [];
              const logger: JsonLogger = {
                log: (...entry: unknown[]) => {
                  logged.push(entry);
                },
                child() {
                  return logger;
                },
              };

              interface TestMedia extends BridgeMedia {
                handlers: BridgeMediaHandlers;
                closed: boolean;
                captureImpl?: (samples: Int16Array) => Promise<void>;
              }

              const medias: TestMedia[] = [];
              const bridge = new VoiceBridge({
                livekitUrl: "ws://127.0.0.1:17880",
                livekitApiKey: apiKey,
                livekitApiSecret: apiSecret,
                logger,
                limits: { holdMs: 50, ackIntervalMs: 1_000 },
                connect: async (input) => {
                  const entry: TestMedia = {
                    trackSid: `TR_${medias.length + 1}`,
                    queuedMs: 0,
                    handlers: input.handlers,
                    closed: false,
                    async capture(samples) {
                      if (entry.captureImpl) {
                        await entry.captureImpl(samples);
                      }
                    },
                    async publishLive() {},
                    async close() {
                      entry.closed = true;
                    },
                  };
                  medias.push(entry);
                  return entry;
                },
              });

              const sessionId = "vs_fault_pbt";
              const cred1 = signGrant(sessionId, apiKey, apiSecret, {
                generation: 1,
                purpose: "chat_live",
                phoneId: "phone_1",
              });
              const cred2 = signGrant(sessionId, apiKey, apiSecret, {
                generation: 2,
                purpose: "chat_live",
                phoneId: "phone_1",
              });

              try {
                const ws1 = new MockWebSocket();
                bridge.accept(ws1 as unknown as WebSocket, "phone_1");
                ws1.emit(
                  "message",
                  Buffer.from(
                    JSON.stringify({
                      type: "start",
                      sample_rate: bridgeSampleRate,
                      voice_session_id: sessionId,
                      credential: cred1,
                      purpose: "chat_live",
                    }),
                  ),
                  false,
                );
                await vi.waitFor(() => expect(medias.length).toBe(1), {
                  interval: 5,
                });
                await vi.waitFor(
                  () =>
                    expect(
                      ws1.sentText.some((m) => m.includes('"published"')),
                    ).toBe(true),
                  { interval: 5 },
                );

                if (faultKind === "socket_error") {
                  ws1.emit(
                    "error",
                    new Error(`socket reset secret=${apiSecret} cred=${cred1}`),
                  );
                  expect(ws1.terminated).toBe(true);
                } else if (faultKind === "binary_send_fail") {
                  ws1.failNextSend = new Error(
                    `EPIPE secret=${apiSecret} cred=${cred1}`,
                  );
                  medias[0]!.handlers.replyAudio(new Int16Array([1, 2, 3]));
                  await vi.waitFor(() => expect(ws1.terminated).toBe(true), {
                    interval: 5,
                  });
                } else if (faultKind === "text_send_fail") {
                  ws1.failNextSend = new Error(
                    `ECONNRESET secret=${apiSecret} cred=${cred1}`,
                  );
                  medias[0]!.handlers.liveEvent({ type: "ping" });
                  await vi.waitFor(() => expect(ws1.terminated).toBe(true), {
                    interval: 5,
                  });
                } else if (faultKind === "active_capture_fail") {
                  medias[0]!.captureImpl = async () => {
                    throw new Error(
                      `capture failed secret=${apiSecret} cred=${cred1}`,
                    );
                  };
                  ws1.emit("message", encodeAudioFrame(0), true);
                  await vi.waitFor(() => expect(bridge.sessionCount).toBe(0), {
                    interval: 5,
                  });
                  expect(medias[0]!.closed).toBe(true);
                } else {
                  // Stale media capture error after generation replacement: session survives on gen 2!
                  let rejectFirstCapture!: (err: Error) => void;
                  let enteredCapture!: () => void;
                  const captureEntered = new Promise<void>((resolve) => {
                    enteredCapture = resolve;
                  });
                  medias[0]!.captureImpl = async () => {
                    enteredCapture();
                    await new Promise<void>((_res, rej) => {
                      rejectFirstCapture = rej;
                    });
                  };
                  const origClose = medias[0]!.close;
                  medias[0]!.close = async () => {
                    await origClose();
                    rejectFirstCapture(
                      new Error(`stale capture secret=${apiSecret}`),
                    );
                  };
                  ws1.emit("message", encodeAudioFrame(0), true);
                  await captureEntered;

                  const ws2 = new MockWebSocket();
                  bridge.accept(ws2 as unknown as WebSocket, "phone_1");
                  ws2.emit(
                    "message",
                    Buffer.from(
                      JSON.stringify({
                        type: "start",
                        sample_rate: bridgeSampleRate,
                        voice_session_id: sessionId,
                        credential: cred2,
                        purpose: "chat_live",
                        resume_from: 0,
                      }),
                    ),
                    false,
                  );
                  await vi.waitFor(() => expect(medias.length).toBe(2), {
                    interval: 5,
                  });
                  await vi.waitFor(
                    () =>
                      expect(
                        ws2.sentText.some((m) => m.includes('"published"')),
                      ).toBe(true),
                    { interval: 5 },
                  );
                  expect(bridge.sessionCount).toBe(1);
                  expect(medias[1]!.closed).toBe(false);
                }

                const serialized = JSON.stringify(logged);
                expect(serialized).not.toContain(apiSecret);
                expect(serialized).not.toContain(cred1);
                expect(serialized).not.toContain(cred2);
              } finally {
                await bridge.close();
              }
            },
          ),
          { numRuns: 30 },
        );

        await new Promise((r) => setTimeout(r, 10));
        expect(unhandled).toEqual([]);
      } finally {
        process.off("unhandledRejection", onUnhandled);
      }
    });
  });

  describe("voice-bridge-server-error-redaction-and-socket-guards (f76103b7a)", () => {
    it("handles HTTP server, WebSocketServer, and rejected upgrade socket errors without crashing or leaking secrets", async () => {
      const secretArb = fc
        .stringMatching(/^[A-Za-z0-9]{12,20}$/)
        .map((s) => `SRVSEC_${s}`);

      await fc.assert(
        fc.asyncProperty(
          secretArb,
          secretArb,
          async (bridgeToken, apiSecret) => {
            const logged: unknown[] = [];
            const logger: JsonLogger = {
              log: (...entry: unknown[]) => {
                logged.push(entry);
              },
              child() {
                return logger;
              },
            };

            const handle = await startBridgeServer({
              port: 0,
              token: bridgeToken,
              livekitUrl: "ws://127.0.0.1:17880",
              livekitApiKey: "k_test",
              livekitApiSecret: apiSecret,
              connect: async () => ({
                trackSid: "TR_1",
                queuedMs: 0,
                capture: async () => {},
                publishLive: async () => {},
                close: async () => {},
              }),
              logger,
            });

            try {
              const httpServer = serverCapture.lastHttpServer!;
              const wsServer = serverCapture.lastWsServer!;

              httpServer.emit(
                "error",
                new Error(`http error tok=${bridgeToken} sec=${apiSecret}`),
              );
              wsServer.emit(
                "error",
                new Error(`ws error tok=${bridgeToken} sec=${apiSecret}`),
              );

              // Emit an upgrade with a rejected socket that errors when written/ended.
              const faultySocket = new Duplex({
                read() {},
                write(_chunk, _enc, cb) {
                  cb(new Error(`broken pipe ${bridgeToken}`));
                },
              });
              const syntheticReq = {
                url: voiceBridgePath,
                headers: { host: "evil.example:8000" },
              } as unknown as IncomingMessage;
              httpServer.emit(
                "upgrade",
                syntheticReq,
                faultySocket,
                Buffer.alloc(0),
              );
              await new Promise((r) => setTimeout(r, 0));

              const serialized = JSON.stringify(logged);
              expect(serialized).toContain("voice_bridge.server_error");
              expect(serialized).toContain("voice_bridge.ws_server_error");
              expect(serialized).not.toContain(bridgeToken);
              expect(serialized).not.toContain(apiSecret);
            } finally {
              await handle.close();
            }
          },
        ),
        { numRuns: 15 },
      );
    });
  });

  describe("local-tts-wav-decoder-bounds-and-redirect-blocking (f055ff19a)", () => {
    it("bounds WAV decoding to valid rates/channels/chunks/finite samples and blocks all 3xx redirects", async () => {
      // Random buffers never throw non-VoiceFailure
      fc.assert(
        fc.property(
          fc.uint8Array({ minLength: 0, maxLength: 256 }),
          (bytes) => {
            try {
              const decoded = decodeWavToMonoPcm16(Buffer.from(bytes));
              expect(decoded.sampleRate).toBeGreaterThanOrEqual(8_000);
              expect(decoded.sampleRate).toBeLessThanOrEqual(192_000);
            } catch (err) {
              expect(err).toBeInstanceOf(VoiceFailure);
            }
          },
        ),
        { numRuns: 150 },
      );

      // Invalid sample rates, channel counts, >256 chunks, or non-finite float32 fail with VoiceFailure
      const invalidWavSpecArb = fc.oneof(
        fc.integer({ min: 0, max: 7_999 }).map((sampleRate) => ({
          audioFormat: 1,
          numChannels: 1,
          sampleRate,
          bitsPerSample: 16,
          dataBytes: Buffer.alloc(4),
        })),
        fc.integer({ min: 192_001, max: 500_000 }).map((sampleRate) => ({
          audioFormat: 1,
          numChannels: 1,
          sampleRate,
          bitsPerSample: 16,
          dataBytes: Buffer.alloc(4),
        })),
        fc.constantFrom(0, 9, 16).map((numChannels) => ({
          audioFormat: 1,
          numChannels,
          sampleRate: 24_000,
          bitsPerSample: 16,
          dataBytes: Buffer.alloc(32),
        })),
        fc.integer({ min: 257, max: 290 }).map((extraJunkChunks) => ({
          audioFormat: 1,
          numChannels: 1,
          sampleRate: 24_000,
          bitsPerSample: 16,
          dataBytes: Buffer.alloc(4),
          extraJunkChunks,
        })),
        fc
          .constantFrom(
            Number.NaN,
            Number.POSITIVE_INFINITY,
            Number.NEGATIVE_INFINITY,
          )
          .map((badFloat) => {
            const dataBytes = Buffer.alloc(4);
            dataBytes.writeFloatLE(badFloat, 0);
            return {
              audioFormat: 3,
              numChannels: 1,
              sampleRate: 24_000,
              bitsPerSample: 32,
              dataBytes,
            };
          }),
      );

      fc.assert(
        fc.property(invalidWavSpecArb, (spec) => {
          const wav = buildCustomWav(spec);
          expect(() => decodeWavToMonoPcm16(wav)).toThrow(VoiceFailure);
        }),
        { numRuns: 100 },
      );

      // Valid WAVs across 1..8 channels and [8000, 192000] Hz decode cleanly
      fc.assert(
        fc.property(
          fc.integer({ min: 8_000, max: 192_000 }),
          fc.integer({ min: 1, max: 8 }),
          fc.integer({ min: 1, max: 32 }),
          fc.constantFrom(1, 3),
          (sampleRate, numChannels, frames, audioFormat) => {
            const bitsPerSample = audioFormat === 1 ? 16 : 32;
            const bytesPerSample = bitsPerSample / 8;
            const dataBytes = Buffer.alloc(
              frames * numChannels * bytesPerSample,
            );
            const wav = buildCustomWav({
              audioFormat,
              numChannels,
              sampleRate,
              bitsPerSample,
              dataBytes,
            });
            const decoded = decodeWavToMonoPcm16(wav);
            expect(decoded.sampleRate).toBe(sampleRate);
            expect(decoded.pcm.length).toBe(frames);
          },
        ),
        { numRuns: 80 },
      );

      // 3xx redirects blocked as local_tts_redirect_blocked for both streamer and synthesizer
      const target = {
        url: "http://127.0.0.1:4319",
        token: "tok",
        tenantId: "t1",
        ownerActorId: "a1",
        computerId: "c1",
      };
      await fc.assert(
        fc.asyncProperty(fc.integer({ min: 300, max: 399 }), async (status) => {
          const redirectFetch: typeof fetch = async () =>
            ({
              status,
              ok: false,
              headers: new Headers({ location: "http://169.254.169.254/" }),
              body: null,
            }) as unknown as Response;

          const synth = createLocalTtsSynthesizer(target, {
            fetchImpl: redirectFetch,
          });
          await expect(
            synth({ text: "hello", signal: new AbortController().signal }),
          ).rejects.toMatchObject({ code: "local_tts_redirect_blocked" });

          const streamFn = createLocalTtsStreamer(target, {
            fetchImpl: redirectFetch,
          });
          const iterate = async () => {
            for await (const _chunk of streamFn({
              text: "hello",
              signal: new AbortController().signal,
            })) {
              // drain
            }
          };
          await expect(iterate()).rejects.toMatchObject({
            code: "local_tts_redirect_blocked",
          });
        }),
        { numRuns: 30 },
      );
    });
  });

  describe("voice-bridge-jwt-grant-verification-and-upgrade-boundary (f055ff19a)", () => {
    it("strictly validates JWT grants, enforces nbf clock skew, and caps pending sockets with TOO_MANY_SESSIONS", async () => {
      const apiKey = "lk-key";
      const apiSecret = "lk-secret-32-bytes-minimum-value";
      const sessionId = "vs_jwt_pbt";

      // 1. Arbitrary garbage & crafted invalid JWTs return undefined
      const invalidJwtArb = fc.oneof(
        fc.string({ minLength: 0, maxLength: 100 }),
        fc.constant(`${signGrant(sessionId, apiKey, apiSecret)}=`), // non-base64url padding
        fc.constant(signGrant(sessionId, apiKey, apiSecret, { alg: "none" })),
        fc.constant(signGrant(sessionId, apiKey, apiSecret, { alg: "HS512" })),
        fc.constant(signGrant(sessionId, "wrong-key", apiSecret)),
        fc.constant(signGrant(sessionId, apiKey, "wrong-secret")),
        fc.constant(signGrant("other-session", apiKey, apiSecret)),
        fc.constant(signGrant(sessionId, apiKey, apiSecret, { generation: 0 })),
        fc.constant(
          signGrant(sessionId, apiKey, apiSecret, {
            rawPayloadJson: `{"__proto__":{"polluted":true},"iss":"${apiKey}","sub":"publisher-${sessionId}","exp":9999999999,"video":{"room":"voice-${sessionId}","roomJoin":true},"attributes":{"linger.voice_generation":"1"}}`,
          }),
        ),
        fc.constant(
          signGrant(sessionId, apiKey, apiSecret, {
            rawPayloadJson: `{"constructor":{},"iss":"${apiKey}","sub":"publisher-${sessionId}","exp":9999999999,"video":{"room":"voice-${sessionId}","roomJoin":true},"attributes":{"linger.voice_generation":"1"}}`,
          }),
        ),
      );

      fc.assert(
        fc.property(invalidJwtArb, (token) => {
          expect(
            verifyGrant(token, sessionId, apiKey, apiSecret),
          ).toBeUndefined();
        }),
        { numRuns: 150 },
      );

      // 2. Valid grant round-trips claims and VoiceBridge enforces nbf <= now + 60_000 ms
      await fc.assert(
        fc.asyncProperty(
          fc.integer({ min: -120, max: 180 }),
          async (nbfOffsetSec) => {
            const fixedNowMs = 1_700_000_000_000;
            const fixedNowSec = Math.floor(fixedNowMs / 1_000);
            const bridge = new VoiceBridge({
              livekitUrl: "ws://127.0.0.1:17880",
              livekitApiKey: apiKey,
              livekitApiSecret: apiSecret,
              logger: silentLogger,
              now: () => fixedNowMs,
              connect: async () => ({
                trackSid: "TR_NBF",
                queuedMs: 0,
                capture: async () => {},
                publishLive: async () => {},
                close: async () => {},
              }),
            });

            try {
              const token = signGrant(sessionId, apiKey, apiSecret, {
                expSeconds: fixedNowSec + 600,
                nbfSeconds: fixedNowSec + nbfOffsetSec,
                purpose: "chat_dictation",
              });
              const verified = verifyGrant(token, sessionId, apiKey, apiSecret);
              expect(verified).toBeDefined();
              expect(verified!.notBeforeMs).toBe(
                (fixedNowSec + nbfOffsetSec) * 1_000,
              );

              const ws = new MockWebSocket();
              bridge.accept(ws as unknown as WebSocket, "phone_nbf");
              ws.emit(
                "message",
                Buffer.from(
                  JSON.stringify({
                    type: "start",
                    sample_rate: bridgeSampleRate,
                    voice_session_id: sessionId,
                    credential: token,
                    purpose: "chat_dictation",
                  }),
                ),
                false,
              );

              if (nbfOffsetSec > 60) {
                await vi.waitFor(
                  () =>
                    expect(
                      ws.sentText.some((m) => m.includes("CREDENTIAL_INVALID")),
                    ).toBe(true),
                  { interval: 5 },
                );
              } else {
                await vi.waitFor(
                  () =>
                    expect(
                      ws.sentText.some((m) => m.includes('"published"')),
                    ).toBe(true),
                  { interval: 5 },
                );
              }
            } finally {
              await bridge.close();
            }
          },
        ),
        { numRuns: 30 },
      );

      // 3. Pending socket burst cap -> TOO_MANY_SESSIONS beyond maxPendingSockets (max(16, maxSessions * 4))
      const cappedBridge = new VoiceBridge({
        livekitUrl: "ws://127.0.0.1:17880",
        livekitApiKey: apiKey,
        livekitApiSecret: apiSecret,
        logger: silentLogger,
        limits: { maxSessions: 2, startTimeoutMs: 60_000 },
        connect: async () => ({
          trackSid: "TR_CAP",
          queuedMs: 0,
          capture: async () => {},
          publishLive: async () => {},
          close: async () => {},
        }),
      });
      try {
        // maxPendingSockets = Math.max(16, 2 * 4) = 16
        for (let i = 0; i < 16; i += 1) {
          const pendingWs = new MockWebSocket();
          cappedBridge.accept(pendingWs as unknown as WebSocket, `p_${i}`);
          expect(pendingWs.readyState).toBe(WebSocket.OPEN);
        }
        const overflowWs = new MockWebSocket();
        cappedBridge.accept(overflowWs as unknown as WebSocket, "p_overflow");
        expect(
          overflowWs.sentText.some((m) => m.includes("TOO_MANY_SESSIONS")),
        ).toBe(true);
        expect(overflowWs.readyState).toBe(WebSocket.CLOSED);
      } finally {
        await cappedBridge.close();
      }
    });
  });

  describe("voice-bridge-server-loopback-and-token-boundary (f055ff19a)", () => {
    it("rejects blank tokens, non-loopback Host or any Origin with 403, bad URLs with 400, and bad auth with 401", async () => {
      // Blank tokens rejected on startup
      await fc.assert(
        fc.asyncProperty(
          fc.constantFrom("", " ", "   ", "\t\n\r"),
          async (blankToken) => {
            await expect(
              startBridgeServer({
                port: 0,
                token: blankToken,
                livekitUrl: "ws://127.0.0.1:17880",
                livekitApiKey: "k",
                livekitApiSecret: "s",
                connect: async () => ({
                  trackSid: "TR",
                  queuedMs: 0,
                  capture: async () => {},
                  publishLive: async () => {},
                  close: async () => {},
                }),
                logger: silentLogger,
              }),
            ).rejects.toThrow("VOICE_BRIDGE_TOKEN is required");
          },
        ),
        { numRuns: 10 },
      );

      const bridgeToken = "valid-bridge-token-99999";
      const handle = await startBridgeServer({
        port: 0,
        token: bridgeToken,
        livekitUrl: "ws://127.0.0.1:17880",
        livekitApiKey: "k",
        livekitApiSecret: "s",
        connect: async () => ({
          trackSid: "TR",
          queuedMs: 0,
          capture: async () => {},
          publishLive: async () => {},
          close: async () => {},
        }),
        logger: silentLogger,
      });
      cleanups.push(() => handle.close());

      const rawUpgrade = (requestLine: string, headersBlock: string) =>
        new Promise<string>((resolve, reject) => {
          const socket = createConnection(handle.port, "127.0.0.1", () => {
            socket.write(
              `${requestLine}\r\n` +
                "Connection: Upgrade\r\n" +
                "Upgrade: websocket\r\n" +
                "Sec-WebSocket-Version: 13\r\n" +
                "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n" +
                "X-Linger-Phone-Id: phone_1\r\n" +
                `${headersBlock}\r\n`,
            );
          });
          let out = "";
          socket.on("data", (chunk) => {
            out += chunk.toString("utf8");
          });
          socket.on("end", () => resolve(out));
          socket.on("error", reject);
        });

      // Non-loopback Host or ANY Origin header -> 403
      const forbiddenUpgradeArb = fc.oneof(
        fc
          .constantFrom("evil.example:8000", "0.0.0.0:8000", "192.168.1.2:8000")
          .map(
            (host) =>
              `Host: ${host}\r\nAuthorization: Bearer ${bridgeToken}\r\n`,
          ),
        fc
          .constantFrom("http://127.0.0.1:3000", "https://evil.example", "null")
          .map(
            (origin) =>
              `Host: 127.0.0.1:${handle.port}\r\nOrigin: ${origin}\r\nAuthorization: Bearer ${bridgeToken}\r\n`,
          ),
      );
      await fc.assert(
        fc.asyncProperty(forbiddenUpgradeArb, async (headersBlock) => {
          const response = await rawUpgrade(
            `GET ${voiceBridgePath} HTTP/1.1`,
            headersBlock,
          );
          expect(response).toContain("HTTP/1.1 403 Forbidden");
        }),
        { numRuns: 15 },
      );

      // Protocol-relative upgrade URLs -> 400; synthetic control-char URLs -> 400
      const protoRelRes = await rawUpgrade(
        `GET //evil.example${voiceBridgePath} HTTP/1.1`,
        `Host: 127.0.0.1:${handle.port}\r\nAuthorization: Bearer ${bridgeToken}\r\n`,
      );
      expect(protoRelRes).toContain("HTTP/1.1 400 Bad Request");

      // Direct upgrade emission with ASCII control chars in URL -> 400
      const ctrlUrlArb = fc.constantFrom("\x00", "\x07", "\x1b", "\x7f");
      await fc.assert(
        fc.asyncProperty(ctrlUrlArb, async (ctrl) => {
          let written = "";
          const mockSock = new Duplex({
            read() {},
            write(chunk, _enc, cb) {
              written += Buffer.from(chunk).toString("utf8");
              cb();
            },
          });
          const req = {
            url: `${voiceBridgePath}${ctrl}`,
            headers: {
              host: `127.0.0.1:${handle.port}`,
              authorization: `Bearer ${bridgeToken}`,
              "x-linger-phone-id": "phone_1",
            },
          } as unknown as IncomingMessage;
          serverCapture.lastHttpServer!.emit(
            "upgrade",
            req,
            mockSock,
            Buffer.alloc(0),
          );
          expect(written).toContain("HTTP/1.1 400 Bad Request");
        }),
        { numRuns: 10 },
      );

      // Wrong/missing Authorization header -> 401 before WS upgrade
      const badAuthArb = fc.oneof(
        fc.constant(""),
        fc
          .stringMatching(/^[A-Za-z0-9_-]{4,24}$/)
          .filter((t) => t !== bridgeToken)
          .map((t) => `Authorization: Bearer ${t}\r\n`),
      );
      await fc.assert(
        fc.asyncProperty(badAuthArb, async (authLine) => {
          const response = await rawUpgrade(
            `GET ${voiceBridgePath} HTTP/1.1`,
            `Host: 127.0.0.1:${handle.port}\r\n${authLine}`,
          );
          expect(response).toContain("HTTP/1.1 401 Unauthorized");
        }),
        { numRuns: 15 },
      );
    });
  });

  describe("voice-runtime-config-url-and-storage-dir-validation (f055ff19a)", () => {
    it("rejects invalid URLs (backslashes, control chars, userinfo, query/hash, wrong scheme, port 0) and unsafe storageDir across config loaders", () => {
      const ctrlArb = fc.constantFrom(
        "\x00",
        "\x07",
        "\n",
        "\r",
        "\x1f",
        "\x7f",
      );
      const badHttpUrlArb = fc.oneof(
        fc.constantFrom(
          "http://127.0.0.1:0",
          "http://127.0.0.1:8000\\bad",
          "http://user:pass@127.0.0.1:8000",
          "http://127.0.0.1:8000?k=v",
          "http://127.0.0.1:8000#frag",
          "ws://127.0.0.1:8000",
          "ftp://127.0.0.1:8000",
          "not-a-url",
        ),
        ctrlArb.map((c) => `http://127.0.0.1:8000/${c}x`),
      );
      const badWsUrlArb = fc.oneof(
        fc.constantFrom(
          "ws://127.0.0.1:0",
          "ws://127.0.0.1:17880\\bad",
          "ws://user:pass@127.0.0.1:17880",
          "ws://127.0.0.1:17880?k=v",
          "ws://127.0.0.1:17880#frag",
          "http://127.0.0.1:17880",
          "not-a-url",
        ),
        ctrlArb.map((c) => `ws://127.0.0.1:17880/${c}x`),
      );

      const baseEnv: NodeJS.ProcessEnv = {
        TEAMHUB_BASE_URL: "http://127.0.0.1:4318",
        LINGER_SECRET_SEED: "test-secret-seed-0123456789abcdef0123456789",
        NODE_SERVICES_INTERNAL_URL: "http://127.0.0.1:4319",
      };

      fc.assert(
        fc.property(badWsUrlArb, (badLivekitUrl) => {
          expect(() =>
            loadConfig({ ...baseEnv, LIVEKIT_URL: badLivekitUrl }),
          ).toThrow(/LIVEKIT_URL is invalid/);
          expect(() =>
            loadBridgeConfig({
              VOICE_BRIDGE_TOKEN: "tok",
              LIVEKIT_URL: badLivekitUrl,
            }),
          ).toThrow(/LIVEKIT_URL is invalid/);
        }),
        { numRuns: 80 },
      );

      fc.assert(
        fc.property(badHttpUrlArb, (badHttpUrl) => {
          expect(() =>
            loadConfig({ ...baseEnv, TEAMHUB_BASE_URL: badHttpUrl }),
          ).toThrow(/TEAMHUB_BASE_URL is invalid/);
          expect(() =>
            loadConfig({ ...baseEnv, NODE_SERVICES_INTERNAL_URL: badHttpUrl }),
          ).toThrow(/NODE_SERVICES_INTERNAL_URL is invalid/);
          expect(() =>
            loadConfig({ ...baseEnv, VOICE_LOCAL_ASR_URL: badHttpUrl }),
          ).toThrow(/VOICE_LOCAL_ASR_URL is invalid/);
          expect(() =>
            loadCompanionConfig({
              VOICE_COMPANION_TOKEN: "tok",
              VOICE_COMPANION_STORAGE_DIR: "/tmp/voice-storage",
              VOICE_LOCAL_ASR_URL: badHttpUrl,
            }),
          ).toThrow(/VOICE_LOCAL_ASR_URL is invalid/);
          expect(() =>
            loadCompanionConfig({
              VOICE_COMPANION_TOKEN: "tok",
              VOICE_COMPANION_STORAGE_DIR: "/tmp/voice-storage",
              VOICE_LOCAL_TTS_URL: badHttpUrl,
            }),
          ).toThrow(/VOICE_LOCAL_TTS_URL is invalid/);
          expect(() =>
            loadCompanionConfig({
              VOICE_COMPANION_TOKEN: "tok",
              VOICE_COMPANION_STORAGE_DIR: "/tmp/voice-storage",
              VOICE_LOCAL_LLM_URL: badHttpUrl,
            }),
          ).toThrow(/VOICE_LOCAL_LLM_URL is invalid/);
        }),
        { numRuns: 80 },
      );

      // Storage dir with null bytes, ASCII control chars, or blank is rejected
      const badStorageDirArb = fc.oneof(
        fc.constantFrom("", "   "),
        ctrlArb.map((c) => `/tmp/voice${c}dir`),
      );
      fc.assert(
        fc.property(badStorageDirArb, (badDir) => {
          expect(() =>
            loadCompanionConfig({
              VOICE_COMPANION_TOKEN: "tok",
              VOICE_COMPANION_STORAGE_DIR: badDir,
            }),
          ).toThrow(Error);
        }),
        { numRuns: 40 },
      );
    });
  });

  describe("non-loopback-livekit-default-credential-rejection (9738764a2)", () => {
    it("throws whenever LIVEKIT_URL or WEB_PUBLIC_ORIGIN is non-loopback/malformed and either LiveKit credential uses the public dev default", () => {
      const loopbackWsArb = fc.constantFrom(
        "ws://127.0.0.1:17880",
        "ws://localhost:17880",
        "ws://[::1]:17880",
        "wss://localhost:17880",
      );
      const remoteWsArb = fc.constantFrom(
        "wss://livekit.example.com",
        "ws://192.168.1.20:7880",
        "ws://10.0.0.5:7880",
        "ws://0.0.0.0:7880",
      );
      const webOriginArb = fc.oneof(
        fc.constant({
          value: undefined as string | undefined,
          nonLoopback: false,
        }),
        fc
          .constantFrom(
            "http://127.0.0.1:3000",
            "http://localhost:3000",
            "https://[::1]:3000",
          )
          .map((value) => ({ value, nonLoopback: false })),
        fc
          .constantFrom(
            "https://app.linger.example",
            "http://192.168.1.50:3000",
            "not-a-valid-url",
            ":::malformed",
          )
          .map((value) => ({ value, nonLoopback: true })),
      );
      const livekitEndpointArb = fc.oneof(
        loopbackWsArb.map((url) => ({ url, nonLoopback: false })),
        remoteWsArb.map((url) => ({ url, nonLoopback: true })),
      );
      const customKeyArb = fc
        .stringMatching(/^prodkey_[a-z0-9]{8,16}$/)
        .filter((k) => k !== DEV_LIVEKIT_KEY);
      const customSecretArb = fc
        .stringMatching(/^prodsecret_[a-z0-9]{24,32}$/)
        .filter((s) => s !== DEV_LIVEKIT_SECRET);

      fc.assert(
        fc.property(
          livekitEndpointArb,
          webOriginArb,
          fc.oneof(fc.constant(DEV_LIVEKIT_KEY), customKeyArb),
          fc.oneof(fc.constant(DEV_LIVEKIT_SECRET), customSecretArb),
          (lk, webOrigin, apiKey, apiSecret) => {
            const env: NodeJS.ProcessEnv = {
              TEAMHUB_BASE_URL: "http://127.0.0.1:4318",
              LINGER_SECRET_SEED: "test-secret-seed-0123456789abcdef0123456789",
              VOICE_BRIDGE_TOKEN: "bridge-tok-123",
              LIVEKIT_URL: lk.url,
              LIVEKIT_API_KEY: apiKey,
              LIVEKIT_API_SECRET: apiSecret,
              ...(webOrigin.value !== undefined
                ? { WEB_PUBLIC_ORIGIN: webOrigin.value }
                : {}),
            };
            const isNonLoopback = lk.nonLoopback || webOrigin.nonLoopback;
            const usesDefaultCred =
              apiKey === DEV_LIVEKIT_KEY || apiSecret === DEV_LIVEKIT_SECRET;
            const shouldThrow = isNonLoopback && usesDefaultCred;

            if (shouldThrow) {
              expect(() => loadConfig(env)).toThrow(
                /public development defaults/,
              );
              expect(() => loadBridgeConfig(env)).toThrow(
                /public development defaults/,
              );
            } else {
              expect(loadConfig(env).livekitUrl).toBe(lk.url);
              expect(loadBridgeConfig(env).livekitUrl).toBe(lk.url);
            }
          },
        ),
        { numRuns: 200 },
      );
    });
  });
});
