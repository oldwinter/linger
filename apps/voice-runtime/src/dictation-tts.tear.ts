import {
  assert,
  choice,
  expect,
  host,
  test,
  type Choice,
} from "@anomaly/tear/mbt";
import type { AudioFrame } from "@livekit/rtc-node";

import {
  DictationTtsController,
  type DictationTtsAudioSink,
} from "./dictation-tts.js";

type Act =
  | { op: "speak"; msgId: "m1" | "m2" | "m3" }
  | { op: "pause" }
  | { op: "resume" }
  | { op: "cancel" }
  | { op: "emitStreamChunk"; synthId: number; sampleTag: number }
  | { op: "finishStream"; synthId: number }
  | { op: "resolveCapture"; captureId: number }
  | { op: "resolvePlayout"; playoutId: number }
  | { op: "close" };

interface Reply {
  op: string;
  detail?: string;
}

interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (reason?: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

interface PendingStream {
  readonly id: number;
  readonly msgId: string;
  readonly queue: Int16Array[];
  waiter?: Deferred<void>;
  done: boolean;
  readonly signal: AbortSignal;
}

interface PendingCapture {
  readonly id: number;
  readonly sampleTag: number;
  readonly deferred: Deferred<void>;
  settled: boolean;
}

interface PendingPlayout {
  readonly id: number;
  readonly deferred: Deferred<void>;
  settled: boolean;
}
interface Snap {
  readonly isPlaying: boolean;
  readonly isAudioActive: boolean;
  readonly isPaused: boolean;
  readonly pendingStreams: number;
  readonly pendingCaptures: number;
  readonly pendingPlayouts: number;
  readonly queuedFramesOnSink: number;
  readonly staleClearWipedActiveMessage: boolean;
  readonly staleFrameEnteredActiveReplay: boolean;
}

class TtsHarness {
  readonly controller: DictationTtsController;
  nextStreamId = 1;
  nextCaptureId = 1;
  nextPlayoutId = 1;
  readonly streams: PendingStream[] = [];
  readonly captures: PendingCapture[] = [];
  readonly playouts: PendingPlayout[] = [];
  // Tags currently queued on the shared AudioSink (each 480-sample frame carries its message tag)
  readonly sinkFrames: number[] = [];
  activeMsgTag = 0;
  // Set true when clearQueue() runs while activeMsgTag has frames queued and
  // neither speak()/cancel()/pause() initiated the clear!
  inExplicitControlOp = false;
  staleClearWipedActiveMessage = false;
  staleFrameEnteredActiveReplay = false;
  sinkClosed = false;

  constructor() {
    const sink: DictationTtsAudioSink = {
      get queuedDuration() {
        return sinkFramesRef.length * 20;
      },
      captureFrame: (frame: AudioFrame) => {
        const tag = frame.data[0] ?? 0;
        if (this.activeMsgTag !== 0 && tag !== this.activeMsgTag && tag !== 0) {
          this.staleFrameEnteredActiveReplay = true;
        }
        this.sinkFrames.push(tag);
        const deferred = createDeferred<void>();
        this.captures.push({
          id: this.nextCaptureId++,
          sampleTag: tag,
          deferred,
          settled: false,
        });
        return deferred.promise;
      },
      waitForPlayout: () => {
        const deferred = createDeferred<void>();
        this.playouts.push({
          id: this.nextPlayoutId++,
          deferred,
          settled: false,
        });
        return deferred.promise;
      },
      clearQueue: () => {
        if (
          !this.inExplicitControlOp &&
          this.activeMsgTag !== 0 &&
          this.sinkFrames.includes(this.activeMsgTag)
        ) {
          this.staleClearWipedActiveMessage = true;
        }
        this.sinkFrames.length = 0;
      },
      close: async () => {
        this.sinkClosed = true;
        this.sinkFrames.length = 0;
      },
    };
    const sinkFramesRef = this.sinkFrames;

    this.controller = new DictationTtsController({
      publishTrack: async () => sink,
      synthesize: async () => ({
        pcm: new Int16Array(0),
        sampleRate: 24_000,
      }),
      synthesizeStream: (input) => {
        const pending: PendingStream = {
          id: this.nextStreamId++,
          msgId: input.text,
          queue: [],
          done: false,
          signal: input.signal,
        };
        input.signal.addEventListener(
          "abort",
          () => {
            pending.done = true;
            pending.waiter?.resolve();
          },
          { once: true },
        );
        this.streams.push(pending);
        return (async function* () {
          while (true) {
            if (pending.queue.length > 0) {
              yield {
                pcm: pending.queue.shift()!,
                sampleRate: 24_000,
              };
              continue;
            }
            if (pending.done) return;
            pending.waiter = createDeferred<void>();
            await pending.waiter.promise;
            pending.waiter = undefined;
          }
        })();
      },
    });
  }

  private msgTag(msgId: "m1" | "m2" | "m3"): number {
    return msgId === "m1" ? 101 : msgId === "m2" ? 202 : 303;
  }

  private async settle(): Promise<void> {
    for (let i = 0; i < 8; i += 1) {
      await Promise.resolve();
    }
  }

  async perform(a: Act): Promise<Reply> {
    switch (a.op) {
      case "speak": {
        this.inExplicitControlOp = true;
        this.activeMsgTag = this.msgTag(a.msgId);
        void this.controller
          .speak({
            messageId: a.msgId,
            text: `Hello from ${a.msgId}.`,
          })
          .catch(() => undefined);
        this.inExplicitControlOp = false;
        await this.settle();
        return { op: "speak", detail: a.msgId };
      }
      case "pause": {
        this.inExplicitControlOp = true;
        const ok = this.controller.pause();
        this.inExplicitControlOp = false;
        await this.settle();
        return { op: "pause", detail: String(ok) };
      }
      case "resume": {
        this.controller.resume();
        await this.settle();
        return { op: "resume" };
      }
      case "cancel": {
        this.inExplicitControlOp = true;
        this.activeMsgTag = 0;
        this.controller.cancel("user");
        this.inExplicitControlOp = false;
        await this.settle();
        return { op: "cancel" };
      }
      case "emitStreamChunk": {
        const s = this.streams.find(
          (item) => item.id === a.synthId && !item.done,
        );
        if (!s) return { op: "emitStreamChunk", detail: "missing" };
        // Emit one 20ms frame (480 samples at 24kHz) tagged with sampleTag
        const pcm = new Int16Array(480);
        pcm.fill(a.sampleTag);
        s.queue.push(pcm);
        s.waiter?.resolve();
        await this.settle();
        return { op: "emitStreamChunk", detail: `s${s.id}:tag${a.sampleTag}` };
      }
      case "finishStream": {
        const s = this.streams.find(
          (item) => item.id === a.synthId && !item.done,
        );
        if (!s) return { op: "finishStream", detail: "missing" };
        s.done = true;
        s.waiter?.resolve();
        await this.settle();
        return { op: "finishStream", detail: `s${s.id}` };
      }
      case "resolveCapture": {
        const c = this.captures.find(
          (item) => item.id === a.captureId && !item.settled,
        );
        if (!c) return { op: "resolveCapture", detail: "missing" };
        c.settled = true;
        c.deferred.resolve();
        await this.settle();
        return { op: "resolveCapture", detail: `c${c.id}:tag${c.sampleTag}` };
      }
      case "resolvePlayout": {
        const p = this.playouts.find(
          (item) => item.id === a.playoutId && !item.settled,
        );
        if (!p) return { op: "resolvePlayout", detail: "missing" };
        p.settled = true;
        this.sinkFrames.length = 0;
        p.deferred.resolve();
        await this.settle();
        return { op: "resolvePlayout" };
      }
      case "close": {
        this.inExplicitControlOp = true;
        this.activeMsgTag = 0;
        for (const s of this.streams) {
          s.done = true;
          s.waiter?.resolve();
        }
        for (const c of this.captures) {
          if (!c.settled) {
            c.settled = true;
            c.deferred.resolve();
          }
        }
        for (const p of this.playouts) {
          if (!p.settled) {
            p.settled = true;
            p.deferred.resolve();
          }
        }
        await this.controller.close();
        this.inExplicitControlOp = false;
        return { op: "close" };
      }
    }
  }

  observe(): Snap {
    return {
      isPlaying: this.controller.isPlaying,
      isAudioActive: this.controller.isAudioActive,
      isPaused: this.controller.isPaused,
      pendingStreams: this.streams.filter((s) => !s.done).length,
      pendingCaptures: this.captures.filter((c) => !c.settled).length,
      pendingPlayouts: this.playouts.filter((p) => !p.settled).length,
      queuedFramesOnSink: this.sinkFrames.length,
      staleClearWipedActiveMessage: this.staleClearWipedActiveMessage,
      staleFrameEnteredActiveReplay: this.staleFrameEnteredActiveReplay,
    };
  }

  async close(): Promise<void> {
    await this.perform({ op: "close" });
  }
}

const ttsHost = host<TtsHarness, Act, Reply, Snap>({
  open: () => new TtsHarness(),
  act: (app, a) => app.perform(a),
  observe: (app) => app.observe(),
  close: (app) => app.close(),
});

export default test<Act, Record<string, never>, { tts: typeof ttsHost }>({
  id: "dictation-tts-controller",
  maxSteps: 14,
  hosts: { tts: ttsHost },
  choices(w): Choice<Act>[] {
    const app = w.apps.tts;
    const out: Choice<Act>[] = [
      choice({ op: "speak", msgId: "m1" }, 3),
      choice({ op: "speak", msgId: "m2" }, 3),
      choice({ op: "pause" }, 2),
      choice({ op: "resume" }, 2),
      choice({ op: "cancel" }),
    ];
    for (const s of app.streams) {
      if (!s.done) {
        const tag = s.msgId.includes("m1")
          ? 101
          : s.msgId.includes("m2")
            ? 202
            : 303;
        out.push(
          choice({ op: "emitStreamChunk", synthId: s.id, sampleTag: tag }, 4),
        );
        out.push(choice({ op: "finishStream", synthId: s.id }, 2));
      }
    }
    for (const c of app.captures) {
      if (!c.settled) {
        out.push(choice({ op: "resolveCapture", captureId: c.id }, 4));
      }
    }
    for (const p of app.playouts) {
      if (!p.settled) {
        out.push(choice({ op: "resolvePlayout", playoutId: p.id }, 2));
      }
    }
    return out;
  },
  act(w, a) {
    w.hosts.tts.send(a);
  },
  check(w) {
    const s = w.snapshots.tts;
    assert(
      !s.staleClearWipedActiveMessage,
      "superseded-speak-must-not-clear-new-audio",
      "an old superseded speak() called sink.clearQueue() after a newer speak() already queued audio frames",
    );
    assert(
      !s.staleFrameEnteredActiveReplay,
      "superseded-speak-must-not-capture-stale-frame",
      "a stale frame from a superseded speak() was captured while a newer message was active",
    );
    expect(s.queuedFramesOnSink >= 0, "sink-queue-non-negative").toEqual(true);
  },
});
