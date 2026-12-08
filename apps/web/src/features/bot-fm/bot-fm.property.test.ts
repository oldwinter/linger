import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  createBotFmAudioEngine,
  DJ_DUCK_FACTOR,
  type BotFmAudioEngine,
  type BotFmEarconKind,
} from "./audio-engine";
import {
  BOT_FM_PREVIEW_SUSPEND_DELAY_MS,
  disableBotFm,
  dismissBotFmBar,
  dispatchBotFmActivityEvent,
  enableBotFm,
  getBotFmState,
  pauseBotFmForExclusiveAudio,
  previewBotFmEarcon,
  registerBotFmExclusiveAudioListener,
  resetBotFmForTest,
  resetBotFmSession,
  resumeSuspendedBotFm,
  setBotFmAudioEngineLoaderForTest,
  setBotFmDjMode,
  setBotFmFetchForTest,
} from "./store";

// Covers commits b28815df0 (bot-fm-session-generation-lifecycle, bot-fm-audio-engine-generation-cleanup)
// and b06002dac (bot-fm-exclusive-audio-focus-mutex).

interface Deferred<T> {
  readonly promise: Promise<T>;
  resolve(value: T): void;
  reject(reason?: unknown): void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, reject, resolve };
}

function createStubEngine(): {
  readonly engine: BotFmAudioEngine;
  readonly stopSpy: ReturnType<typeof vi.fn>;
  readonly suspendSpy: ReturnType<typeof vi.fn>;
  readonly pendingDrops: Deferred<boolean>[];
} {
  const stopSpy = vi.fn();
  const suspendSpy = vi.fn(async () => {});
  const pendingDrops: Deferred<boolean>[] = [];

  const engine: BotFmAudioEngine = {
    getStatus: () => "playing",
    playEarcon: async () => "playing",
    playVoiceDrop: async () => {
      const gate = createDeferred<boolean>();
      pendingDrops.push(gate);
      return await gate.promise;
    },
    resume: async () => "playing",
    start: async () => "playing",
    stop: stopSpy,
    suspend: suspendSpy,
    updateConfig: vi.fn(),
  };
  return { engine, pendingDrops, stopSpy, suspendSpy };
}

describe("Bot FM store session generation lifecycle [b28815df0]", () => {
  afterEach(() => {
    resetBotFmForTest();
    vi.useRealTimers();
  });

  type LifecycleCmd =
    | { kind: "enable"; failLoader: boolean }
    | { kind: "disable" }
    | { kind: "reset" }
    | { kind: "pause" }
    | { kind: "resume" }
    | { kind: "dismiss" }
    | { kind: "preview"; earcon: BotFmEarconKind }
    | { kind: "dispatch"; signal: "needs_you" | "done" | "working" }
    | { kind: "flush-loaders" }
    | { kind: "flush-drops" };

  const cmdArb: fc.Arbitrary<LifecycleCmd> = fc.oneof(
    fc.record({
      failLoader: fc.boolean(),
      kind: fc.constant("enable" as const),
    }),
    fc.constant({ kind: "disable" as const }),
    fc.constant({ kind: "reset" as const }),
    fc.constant({ kind: "pause" as const }),
    fc.constant({ kind: "resume" as const }),
    fc.constant({ kind: "dismiss" as const }),
    fc.record({
      earcon: fc.constantFrom<BotFmEarconKind>(
        "working",
        "done",
        "needs_you",
        "error",
      ),
      kind: fc.constant("preview" as const),
    }),
    fc.record({
      kind: fc.constant("dispatch" as const),
      signal: fc.constantFrom(
        "needs_you" as const,
        "done" as const,
        "working" as const,
      ),
    }),
    fc.constant({ kind: "flush-loaders" as const }),
    fc.constant({ kind: "flush-drops" as const }),
  );

  it("fences stale async engine loads and DJ drops across disable/reset/dismiss and recovers after loader failures", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(cmdArb, { minLength: 1, maxLength: 18 }),
        async (commands) => {
          resetBotFmForTest();
          setBotFmDjMode("all_key_events");

          const stub = createStubEngine();
          let nextLoaderFails = false;
          const pendingLoads: {
            deferred: Deferred<{ createBotFmAudioEngine(): BotFmAudioEngine }>;
            shouldFail: boolean;
          }[] = [];

          setBotFmAudioEngineLoaderForTest(() => {
            const deferred = createDeferred<{
              createBotFmAudioEngine(): BotFmAudioEngine;
            }>();
            pendingLoads.push({ deferred, shouldFail: nextLoaderFails });
            return deferred.promise;
          });

          const pendingFetches: Deferred<Response>[] = [];
          setBotFmFetchForTest(async () => {
            const deferred = createDeferred<Response>();
            pendingFetches.push(deferred);
            return await deferred.promise;
          });

          const inflight: Promise<unknown>[] = [];
          let clock = 1_000_000;

          const drainPending = async () => {
            while (pendingLoads.length > 0) {
              const item = pendingLoads.shift()!;
              if (item.shouldFail) {
                item.deferred.reject(new Error("chunk failed"));
              } else {
                item.deferred.resolve({
                  createBotFmAudioEngine: () => stub.engine,
                });
              }
            }
            while (pendingFetches.length > 0) {
              const req = pendingFetches.shift()!;
              req.resolve(
                new Response(
                  JSON.stringify({
                    audio_base64: "AQID",
                    text: "Milestone reached",
                  }),
                  {
                    headers: { "content-type": "application/json" },
                    status: 200,
                  },
                ),
              );
            }
            await Promise.resolve();
            await Promise.resolve();
            while (stub.pendingDrops.length > 0) {
              stub.pendingDrops.shift()!.resolve(true);
            }
            await Promise.resolve();
            await Promise.resolve();
          };

          for (const cmd of commands) {
            if (cmd.kind === "enable") {
              nextLoaderFails = cmd.failLoader;
              inflight.push(enableBotFm());
            } else if (cmd.kind === "disable") {
              disableBotFm();
              const s = getBotFmState();
              expect(s.enabled).toBe(false);
              expect(s.audioStatus).toBe("off");
              expect(s.djSpeaking).toBe(false);
              expect(s.pausedForExclusiveAudio).toBe(false);
            } else if (cmd.kind === "reset") {
              resetBotFmSession();
              const s = getBotFmState();
              expect(s.enabled).toBe(false);
              expect(s.audioStatus).toBe("off");
              expect(s.djSpeaking).toBe(false);
              expect(s.hasActiveSession).toBe(false);
            } else if (cmd.kind === "pause") {
              pauseBotFmForExclusiveAudio();
              expect(getBotFmState().enabled).toBe(false);
              expect(getBotFmState().djSpeaking).toBe(false);
            } else if (cmd.kind === "resume") {
              nextLoaderFails = false;
              inflight.push(resumeSuspendedBotFm());
            } else if (cmd.kind === "dismiss") {
              dismissBotFmBar();
              const s = getBotFmState();
              expect(s.enabled).toBe(false);
              expect(s.hasActiveSession).toBe(false);
              expect(s.djSpeaking).toBe(false);
              expect(s.pausedForExclusiveAudio).toBe(false);
            } else if (cmd.kind === "preview") {
              nextLoaderFails = false;
              inflight.push(previewBotFmEarcon(cmd.earcon));
            } else if (cmd.kind === "dispatch") {
              clock += 120_000;
              inflight.push(
                dispatchBotFmActivityEvent({
                  kind: cmd.signal,
                  nowMs: clock,
                  summary: `Event ${clock}`,
                }),
              );
            } else if (cmd.kind === "flush-loaders") {
              while (pendingLoads.length > 0) {
                const item = pendingLoads.shift()!;
                if (item.shouldFail) {
                  item.deferred.reject(new Error("chunk failed"));
                } else {
                  item.deferred.resolve({
                    createBotFmAudioEngine: () => stub.engine,
                  });
                }
              }
              await Promise.resolve();
              await Promise.resolve();
            } else {
              await drainPending();
            }

            // Mutual exclusion invariant always holds
            const snap = getBotFmState();
            expect(snap.enabled && snap.pausedForExclusiveAudio).toBe(false);
          }

          // After reset, resolving all stale inflight promises must never re-enable audio or set djSpeaking
          resetBotFmSession();
          await drainPending();
          await Promise.allSettled(inflight);

          const afterReset = getBotFmState();
          expect(afterReset.enabled).toBe(false);
          expect(afterReset.audioStatus).toBe("off");
          expect(afterReset.djSpeaking).toBe(false);

          // Future enable after prior loader failures must still succeed cleanly
          nextLoaderFails = false;
          const enableAfterReset = enableBotFm();
          await drainPending();
          const finalStatus = await enableAfterReset;
          expect(finalStatus).toBe("playing");
          expect(getBotFmState().enabled).toBe(true);
        },
      ),
      { numRuns: 40 },
    );
  });

  it("cancels preview suspend timer when enabled before delay elapses", async () => {
    vi.useFakeTimers();
    const stub = createStubEngine();
    setBotFmAudioEngineLoaderForTest(async () => ({
      createBotFmAudioEngine: () => stub.engine,
    }));

    await previewBotFmEarcon("done");
    await enableBotFm();
    await vi.advanceTimersByTimeAsync(BOT_FM_PREVIEW_SUSPEND_DELAY_MS + 500);

    expect(stub.suspendSpy).not.toHaveBeenCalled();
    expect(getBotFmState().enabled).toBe(true);
    vi.useRealTimers();
  });
});

describe("Bot FM exclusive audio focus mutex [b06002dac]", () => {
  afterEach(() => {
    resetBotFmForTest();
  });

  type FocusOp = "enable" | "disable" | "pause" | "resume" | "dismiss";

  it("enforces exclusive-audio mutex, never surfaces bar from idle pause, and isolates throwing listeners", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(
          fc.constantFrom<FocusOp>(
            "enable",
            "disable",
            "pause",
            "resume",
            "dismiss",
          ),
          { minLength: 1, maxLength: 24 },
        ),
        async (ops) => {
          resetBotFmForTest();
          const stub = createStubEngine();
          setBotFmAudioEngineLoaderForTest(async () => ({
            createBotFmAudioEngine: () => stub.engine,
          }));

          let listenerCalls = 0;
          const unsubThrowing = registerBotFmExclusiveAudioListener(() => {
            throw new Error("subscriber error");
          });
          const unsubGood = registerBotFmExclusiveAudioListener(() => {
            listenerCalls += 1;
          });

          try {
            for (const op of ops) {
              const before = getBotFmState();
              if (op === "enable") {
                const callsBefore = listenerCalls;
                await enableBotFm();
                expect(listenerCalls).toBe(callsBefore + 1);
                expect(getBotFmState().enabled).toBe(true);
                expect(getBotFmState().pausedForExclusiveAudio).toBe(false);
              } else if (op === "disable") {
                disableBotFm();
                expect(getBotFmState().enabled).toBe(false);
                expect(getBotFmState().pausedForExclusiveAudio).toBe(false);
              } else if (op === "pause") {
                const yielded = pauseBotFmForExclusiveAudio();
                expect(yielded).toBe(before.enabled);
                const after = getBotFmState();
                expect(after.enabled).toBe(false);
                if (!before.hasActiveSession) {
                  // Yielding focus from idle must never surface the mini bar
                  expect(after.hasActiveSession).toBe(false);
                }
                if (before.enabled) {
                  expect(after.pausedForExclusiveAudio).toBe(true);
                }
              } else if (op === "resume") {
                const callsBefore = listenerCalls;
                await resumeSuspendedBotFm();
                expect(listenerCalls).toBe(callsBefore + 1);
                expect(getBotFmState().enabled).toBe(true);
                expect(getBotFmState().pausedForExclusiveAudio).toBe(false);
              } else {
                dismissBotFmBar();
                const after = getBotFmState();
                expect(after.enabled).toBe(false);
                expect(after.hasActiveSession).toBe(false);
                expect(after.djSpeaking).toBe(false);
                expect(after.pausedForExclusiveAudio).toBe(false);
              }

              const current = getBotFmState();
              expect(current.enabled && current.pausedForExclusiveAudio).toBe(
                false,
              );
            }
          } finally {
            unsubThrowing();
            unsubGood();
          }
        },
      ),
      { numRuns: 50 },
    );
  });
});

interface MockParamRamp {
  readonly kind: "set" | "linear" | "exp" | "cancel";
  readonly value: number;
}

class FakeAudioParam {
  value = 1;
  readonly events: MockParamRamp[] = [];
  setValueAtTime(value: number) {
    this.value = value;
    this.events.push({ kind: "set", value });
    return this;
  }
  linearRampToValueAtTime(value: number) {
    this.value = value;
    this.events.push({ kind: "linear", value });
    return this;
  }
  exponentialRampToValueAtTime(value: number) {
    this.value = value;
    this.events.push({ kind: "exp", value });
    return this;
  }
  cancelScheduledValues() {
    this.events.push({ kind: "cancel", value: this.value });
    return this;
  }
}

class FakeGainNode {
  readonly gain = new FakeAudioParam();
  disconnected = false;
  connect(target: unknown) {
    return target;
  }
  disconnect() {
    this.disconnected = true;
  }
}

class FakeFilterNode {
  type: BiquadFilterType = "lowpass";
  readonly frequency = new FakeAudioParam();
  readonly Q = new FakeAudioParam();
  disconnected = false;
  connect(target: unknown) {
    return target;
  }
  disconnect() {
    this.disconnected = true;
  }
}

class FakeOscillatorNode {
  type: OscillatorType = "sine";
  readonly frequency = new FakeAudioParam();
  readonly detune = new FakeAudioParam();
  stopped = false;
  disconnected = false;
  onended: (() => void) | null = null;
  connect(target: unknown) {
    return target;
  }
  disconnect() {
    this.disconnected = true;
  }
  start() {}
  stop() {
    this.stopped = true;
  }
}

class FakeBufferSourceNode {
  buffer: unknown = null;
  loop = false;
  stopped = false;
  disconnected = false;
  onended: (() => void) | null = null;
  connect(target: unknown) {
    return target;
  }
  disconnect() {
    this.disconnected = true;
  }
  start() {}
  stop() {
    this.stopped = true;
  }
}

describe("Bot FM audio engine voice-drop generation and cleanup [b28815df0]", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("prevents superseded voice drops from restoring Track 1 ducking and cleans up all nodes/timers on stop()", async () => {
    type EngineStep =
      | { kind: "start"; ambientEnabled: boolean; volume: number }
      | { kind: "earcon"; earcon: BotFmEarconKind }
      | { kind: "drop"; shouldFailDecode: boolean }
      | { kind: "resolve-decode"; reverse: boolean }
      | { kind: "end-oldest-source" }
      | { kind: "suspend" }
      | { kind: "stop" };

    const stepArb: fc.Arbitrary<EngineStep> = fc.oneof(
      fc.record({
        ambientEnabled: fc.boolean(),
        kind: fc.constant("start" as const),
        volume: fc.double({ min: 0.1, max: 1, noNaN: true }),
      }),
      fc.record({
        earcon: fc.constantFrom<BotFmEarconKind>(
          "working",
          "done",
          "needs_you",
          "error",
        ),
        kind: fc.constant("earcon" as const),
      }),
      fc.record({
        kind: fc.constant("drop" as const),
        shouldFailDecode: fc.boolean(),
      }),
      fc.record({
        kind: fc.constant("resolve-decode" as const),
        reverse: fc.boolean(),
      }),
      fc.constant({ kind: "end-oldest-source" as const }),
      fc.constant({ kind: "suspend" as const }),
      fc.constant({ kind: "stop" as const }),
    );

    await fc.assert(
      fc.asyncProperty(
        fc.array(stepArb, { minLength: 2, maxLength: 16 }),
        async (steps) => {
          vi.useFakeTimers();

          const gainNodes: FakeGainNode[] = [];
          const oscNodes: FakeOscillatorNode[] = [];
          const bufferSources: FakeBufferSourceNode[] = [];
          const pendingDecodes: {
            deferred: Deferred<{ duration: number }>;
            fail: boolean;
          }[] = [];
          let nextDecodeShouldFail = false;

          class FakeAudioContext {
            state: AudioContextState = "running";
            currentTime = 0;
            sampleRate = 8000;
            destination = {};
            createGain() {
              const node = new FakeGainNode();
              gainNodes.push(node);
              return node;
            }
            createBiquadFilter() {
              return new FakeFilterNode();
            }
            createOscillator() {
              const node = new FakeOscillatorNode();
              oscNodes.push(node);
              return node;
            }
            createBufferSource() {
              const node = new FakeBufferSourceNode();
              bufferSources.push(node);
              return node;
            }
            createBuffer(_channels: number, length: number) {
              const channel = new Float32Array(length);
              return { duration: 1, getChannelData: () => channel };
            }
            decodeAudioData() {
              const deferred = createDeferred<{ duration: number }>();
              pendingDecodes.push({
                deferred,
                fail: nextDecodeShouldFail,
              });
              return deferred.promise;
            }
            async resume() {
              this.state = "running";
            }
            async suspend() {
              this.state = "suspended";
            }
            async close() {
              this.state = "closed";
            }
          }

          vi.stubGlobal("AudioContext", FakeAudioContext);

          const engine = createBotFmAudioEngine();
          const dropPromises: Promise<boolean>[] = [];

          for (const step of steps) {
            if (step.kind === "start") {
              await engine.start({
                ambientEnabled: step.ambientEnabled,
                ambientVolume: step.volume,
                muted: false,
              });
            } else if (step.kind === "earcon") {
              await engine.playEarcon(step.earcon);
            } else if (step.kind === "drop") {
              nextDecodeShouldFail = step.shouldFailDecode;
              dropPromises.push(engine.playVoiceDrop("AQID"));
            } else if (step.kind === "resolve-decode") {
              const batch = step.reverse
                ? pendingDecodes.splice(0).reverse()
                : pendingDecodes.splice(0);
              for (const item of batch) {
                if (item.fail) {
                  item.deferred.reject(new Error("decode failed"));
                } else {
                  item.deferred.resolve({ duration: 1.5 });
                }
              }
              await Promise.resolve();
              await Promise.resolve();
            } else if (step.kind === "end-oldest-source") {
              const active = bufferSources.find((src) => src.onended !== null);
              active?.onended?.();
              await Promise.resolve();
            } else if (step.kind === "suspend") {
              await engine.suspend?.();
            } else {
              engine.stop();
              engine.stop(); // idempotent stop must not throw
              expect(engine.getStatus()).toBe("off");
              expect(vi.getTimerCount()).toBe(0);
            }
          }

          // Specific overlapping-drop ducking check: start ambient at 0.8, overlap two drops,
          // resolve first after second starts -> Track 1 stays ducked at 0.8 * DJ_DUCK_FACTOR!
          engine.stop();
          // Resolve any pending decodes from the command sequence so stale playVoiceDrop calls settle as false.
          for (const item of pendingDecodes.splice(0)) {
            item.deferred.resolve({ duration: 1 });
          }
          await Promise.allSettled(dropPromises);
          gainNodes.length = 0;
          bufferSources.length = 0;
          pendingDecodes.length = 0;

          await engine.start({
            ambientEnabled: true,
            ambientVolume: 0.8,
            muted: false,
          });
          const ambientBus = gainNodes[1]!;

          nextDecodeShouldFail = false;
          const firstDrop = engine.playVoiceDrop("AQID");
          await Promise.resolve();
          const firstDecode = pendingDecodes.shift()!;
          const secondDrop = engine.playVoiceDrop("AQID");
          await Promise.resolve();
          const secondDecode = pendingDecodes.shift()!;

          // Second drop starts first (ducks Track 1); then stale first drop finishes decoding
          secondDecode.deferred.resolve({ duration: 2 });
          await Promise.resolve();
          await Promise.resolve();
          firstDecode.deferred.resolve({ duration: 2 });
          expect(await firstDrop).toBe(false);

          // Track 1 must remain ducked for active second drop
          expect(ambientBus.gain.value).toBeCloseTo(0.8 * DJ_DUCK_FACTOR, 5);

          // Final stop() cleans up active drop, all timers, and all created audio nodes
          engine.stop();
          expect(await secondDrop).toBe(false);
          expect(vi.getTimerCount()).toBe(0);
          for (const osc of oscNodes) {
            expect(osc.disconnected).toBe(true);
          }

          vi.useRealTimers();
        },
      ),
      { numRuns: 30 },
    );
  });
});
