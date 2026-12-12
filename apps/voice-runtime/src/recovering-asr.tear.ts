import {
  assert,
  choice,
  expect,
  host,
  test,
  type Choice,
} from "@anomaly/tear/mbt";

import type { ASREvent, ASRStream } from "./asr.js";
import { ASREventQueue } from "./event-queue.js";
import { RecoveringASRStream } from "./recovering-asr.js";
import { VoiceFailure } from "./voice-failure.js";

type Act =
  | { op: "sendPCM"; samples: number }
  | { op: "finalize" }
  | { op: "discardPending" }
  | { op: "finish" }
  | { op: "close" }
  | { op: "emitPartial"; startMs: number; endMs: number; text: string }
  | { op: "emitFinal"; startMs: number; endMs: number; text: string }
  | { op: "emitProgress"; committedMs: number }
  | { op: "emitFinalizationAck"; endMs: number }
  | { op: "emitUtteranceEnd"; endMs: number }
  | { op: "streamFail"; recoverable: boolean }
  | { op: "streamEnd" }
  | { op: "armNextSendError"; recoverable: boolean }
  | { op: "armNextFinalizeError"; recoverable: boolean }
  | { op: "armNextFinishError"; recoverable: boolean }
  | { op: "holdFactory"; hold: boolean }
  | { op: "releaseFactory" }
  | { op: "advance"; ms: number };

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

class FakeASRStream implements ASRStream {
  readonly id: number;
  readonly queue = new ASREventQueue();
  readonly sentSamples: number[] = [];
  finalizeCount = 0;
  discardCount = 0;
  finishCount = 0;
  closed = false;
  nextSendError?: Error;
  nextFinalizeError?: Error;
  nextFinishError?: Error;

  constructor(id: number) {
    this.id = id;
  }

  async sendPCM(frame: Int16Array): Promise<void> {
    if (this.nextSendError) {
      const err = this.nextSendError;
      this.nextSendError = undefined;
      throw err;
    }
    if (this.closed) {
      throw new VoiceFailure("fake_closed", "closed", { recoverable: true });
    }
    for (let i = 0; i < frame.length; i += 1) {
      this.sentSamples.push(frame[i]!);
    }
  }

  async finalize(): Promise<void> {
    if (this.nextFinalizeError) {
      const err = this.nextFinalizeError;
      this.nextFinalizeError = undefined;
      throw err;
    }
    if (this.closed) {
      throw new VoiceFailure("fake_closed", "closed", { recoverable: true });
    }
    this.finalizeCount += 1;
  }

  discardPending(): void {
    this.discardCount += 1;
  }

  async finish(): Promise<void> {
    if (this.nextFinishError) {
      const err = this.nextFinishError;
      this.nextFinishError = undefined;
      throw err;
    }
    if (this.closed) {
      throw new VoiceFailure("fake_closed", "closed", { recoverable: true });
    }
    this.finishCount += 1;
  }

  events(): AsyncIterable<ASREvent> {
    return this.queue.events();
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.queue.end();
  }
}

interface Snap {
  readonly closed: boolean;
  readonly failed: boolean;
  readonly wantsFinish: boolean;
  readonly streamCount: number;
  readonly openStreamCount: number;
  readonly recoveryCount: number;
  readonly bufferedSamples: number;
  readonly chunkSampleSum: number;
  readonly totalSamples: number;
  readonly committedSamples: number;
  readonly duplicateFinal: boolean;
  readonly postDiscardLeak: boolean;
  readonly nonMonotonicProgress: boolean;
  readonly badProgressOrigin: boolean;
  readonly nonContiguousReplay: boolean;
  readonly factoryPending: boolean;
  readonly currentStreamSamples: number;
  readonly emittedCount: number;
  readonly eventsEnded: boolean;
}

class AsrHarness {
  stream!: RecoveringASRStream;
  readonly underlying: FakeASRStream[] = [];
  readonly advanceClock: (ms: number) => void;
  nextStreamId = 1;
  nextSampleTag = 1;
  recoveryCount = 0;
  holdFactory = false;
  pendingFactory?: Deferred<ASRStream>;
  readonly emitted: ASREvent[] = [];
  readonly seenFinals = new Set<string>();
  duplicateFinal = false;
  postDiscardLeak = false;
  nonMonotonicProgress = false;
  badProgressOrigin = false;
  lastProgressMs = -1;
  discardedThroughMs = 0;
  eventsEnded = false;
  eventsFailed = false;
  private pumpDone!: Promise<void>;

  constructor(advanceClock: (ms: number) => void) {
    this.advanceClock = advanceClock;
  }

  async open(): Promise<void> {
    this.stream = await RecoveringASRStream.open(
      async () => {
        if (this.holdFactory) {
          const d = createDeferred<ASRStream>();
          this.pendingFactory = d;
          return d.promise;
        }
        const s = new FakeASRStream(this.nextStreamId++);
        this.underlying.push(s);
        return s;
      },
      () => {
        this.recoveryCount += 1;
      },
      {
        retryAfterConfirmedMs: 500,
        rotateAfterMs: 2_000,
      },
    );

    this.pumpDone = (async () => {
      try {
        for await (const ev of this.stream.events()) {
          this.emitted.push(ev);
          if (ev.kind === "final") {
            const key = `${ev.startOffsetMs}:${ev.endOffsetMs}`;
            if (this.seenFinals.has(key)) this.duplicateFinal = true;
            this.seenFinals.add(key);
          }
          if (
            (ev.kind === "partial" || ev.kind === "final") &&
            this.discardedThroughMs > 0 &&
            ev.endOffsetMs <= this.discardedThroughMs
          ) {
            this.postDiscardLeak = true;
          }
          if (ev.kind === "progress") {
            if (ev.startOffsetMs !== 0) this.badProgressOrigin = true;
            if (
              ev.committedThroughMs !== undefined &&
              ev.committedThroughMs < this.lastProgressMs
            ) {
              this.nonMonotonicProgress = true;
            }
            if (ev.committedThroughMs !== undefined) {
              this.lastProgressMs = ev.committedThroughMs;
            }
          }
        }
        this.eventsEnded = true;
      } catch {
        this.eventsFailed = true;
        this.eventsEnded = true;
      }
    })();
  }

  private currentUnderlying(): FakeASRStream | undefined {
    return this.underlying.at(-1);
  }

  private async settle(): Promise<void> {
    for (let i = 0; i < 6; i += 1) {
      await Promise.resolve();
    }
  }

  async perform(a: Act): Promise<Reply> {
    switch (a.op) {
      case "sendPCM": {
        const frame = new Int16Array(a.samples);
        const startTag = this.nextSampleTag;
        this.nextSampleTag += a.samples;
        for (let i = 0; i < a.samples; i += 1) {
          frame[i] = (startTag + i) & 0x7fff;
        }
        let detail = "inflight";
        const p = this.stream.sendPCM(frame).then(
          () => {
            detail = `ok@${startTag}`;
          },
          (err: unknown) => {
            detail = `err:${err instanceof Error ? err.message : "x"}`;
          },
        );
        await Promise.race([p, this.settle()]);
        await this.settle();
        return { op: "sendPCM", detail };
      }
      case "finalize": {
        let detail = "inflight";
        const p = this.stream.finalize().then(
          () => {
            detail = "ok";
          },
          (err: unknown) => {
            detail = `err:${err instanceof Error ? err.message : "x"}`;
          },
        );
        await Promise.race([p, this.settle()]);
        await this.settle();
        return { op: "finalize", detail };
      }
      case "discardPending": {
        const internal = this.stream as unknown as { totalSamples: number };
        this.discardedThroughMs = Math.max(
          this.discardedThroughMs,
          (internal.totalSamples / 16_000) * 1000,
        );
        this.stream.discardPending();
        await this.settle();
        return { op: "discardPending" };
      }
      case "finish": {
        await this.stream.finish();
        await this.settle();
        return { op: "finish" };
      }
      case "close": {
        await this.stream.close();
        await this.settle();
        return { op: "close" };
      }
      case "emitPartial": {
        const cur = this.currentUnderlying();
        if (cur && !cur.closed) {
          cur.queue.push({
            kind: "partial",
            startOffsetMs: a.startMs,
            endOffsetMs: a.endMs,
            text: a.text,
          });
        }
        await this.settle();
        return { op: "emitPartial" };
      }
      case "emitFinal": {
        const cur = this.currentUnderlying();
        if (cur && !cur.closed) {
          cur.queue.push({
            kind: "final",
            startOffsetMs: a.startMs,
            endOffsetMs: a.endMs,
            text: a.text,
          });
        }
        await this.settle();
        return { op: "emitFinal" };
      }
      case "emitProgress": {
        const cur = this.currentUnderlying();
        if (cur && !cur.closed) {
          cur.queue.push({
            kind: "progress",
            startOffsetMs: 0,
            endOffsetMs: a.committedMs,
            committedThroughMs: a.committedMs,
          });
        }
        await this.settle();
        return { op: "emitProgress" };
      }
      case "emitFinalizationAck": {
        const cur = this.currentUnderlying();
        if (cur && !cur.closed) {
          cur.queue.push({
            kind: "finalization_ack",
            startOffsetMs: a.endMs,
            endOffsetMs: a.endMs,
          });
        }
        await this.settle();
        return { op: "emitFinalizationAck" };
      }
      case "emitUtteranceEnd": {
        const cur = this.currentUnderlying();
        if (cur && !cur.closed) {
          cur.queue.push({
            kind: "utterance_end",
            startOffsetMs: a.endMs,
            endOffsetMs: a.endMs,
          });
        }
        await this.settle();
        return { op: "emitUtteranceEnd" };
      }
      case "streamFail": {
        const cur = this.currentUnderlying();
        if (cur && !cur.closed) {
          cur.queue.fail(
            new VoiceFailure("provider_drop", "drop", {
              recoverable: a.recoverable,
            }),
          );
        }
        await this.settle();
        return { op: "streamFail" };
      }
      case "streamEnd": {
        const cur = this.currentUnderlying();
        if (cur && !cur.closed) {
          cur.queue.end();
        }
        await this.settle();
        return { op: "streamEnd" };
      }
      case "armNextSendError": {
        const cur = this.currentUnderlying();
        if (cur) {
          cur.nextSendError = new VoiceFailure("send_drop", "send drop", {
            recoverable: a.recoverable,
          });
        }
        return { op: "armNextSendError" };
      }
      case "armNextFinalizeError": {
        const cur = this.currentUnderlying();
        if (cur) {
          cur.nextFinalizeError = new VoiceFailure("fin_drop", "fin drop", {
            recoverable: a.recoverable,
          });
        }
        return { op: "armNextFinalizeError" };
      }
      case "armNextFinishError": {
        const cur = this.currentUnderlying();
        if (cur) {
          cur.nextFinishError = new VoiceFailure("finish_drop", "finish drop", {
            recoverable: a.recoverable,
          });
        }
        return { op: "armNextFinishError" };
      }
      case "holdFactory": {
        this.holdFactory = a.hold;
        return { op: "holdFactory" };
      }
      case "releaseFactory": {
        const pending = this.pendingFactory;
        this.pendingFactory = undefined;
        this.holdFactory = false;
        if (pending) {
          const s = new FakeASRStream(this.nextStreamId++);
          this.underlying.push(s);
          pending.resolve(s);
        }
        await this.settle();
        return { op: "releaseFactory" };
      }
      case "advance": {
        this.advanceClock(a.ms);
        await this.settle();
        return { op: "advance" };
      }
    }
  }

  observe(): Snap {
    const internal = this.stream as unknown as {
      closed: boolean;
      failure?: unknown;
      wantsFinish: boolean;
      chunks: Int16Array[];
      bufferedSamples: number;
      totalSamples: number;
      committedSamples: number;
    };

    let chunkSampleSum = 0;
    for (const c of internal.chunks) chunkSampleSum += c.length;

    const openStreamCount = this.underlying.filter((s) => !s.closed).length;

    let nonContiguousReplay = false;
    for (const s of this.underlying) {
      for (let i = 1; i < s.sentSamples.length; i += 1) {
        const expected = (s.sentSamples[i - 1]! + 1) & 0x7fff;
        if (s.sentSamples[i] !== expected) {
          nonContiguousReplay = true;
          break;
        }
      }
    }

    return {
      closed: internal.closed,
      failed: internal.failure !== undefined || this.eventsFailed,
      wantsFinish: internal.wantsFinish,
      streamCount: this.underlying.length,
      openStreamCount,
      recoveryCount: this.recoveryCount,
      bufferedSamples: internal.bufferedSamples,
      chunkSampleSum,
      totalSamples: internal.totalSamples,
      committedSamples: internal.committedSamples,
      duplicateFinal: this.duplicateFinal,
      postDiscardLeak: this.postDiscardLeak,
      nonMonotonicProgress: this.nonMonotonicProgress,
      badProgressOrigin: this.badProgressOrigin,
      nonContiguousReplay,
      factoryPending: this.pendingFactory !== undefined,
      currentStreamSamples: this.currentUnderlying()?.sentSamples.length ?? 0,
      emittedCount: this.emitted.length,
      eventsEnded: this.eventsEnded,
    };
  }

  async close(): Promise<void> {
    if (this.pendingFactory) {
      const p = this.pendingFactory;
      this.pendingFactory = undefined;
      p.reject(new Error("harness closed"));
    }
    await this.stream.close().catch(() => undefined);
    for (const s of this.underlying) {
      await s.close().catch(() => undefined);
    }
    await this.pumpDone.catch(() => undefined);
  }
}

const asrHost = host<AsrHarness, Act, Reply, Snap>({
  clock: "virtual",
  async open(ctx) {
    const h = new AsrHarness((ms) => {
      void ctx.clock!.advanceMs(ms);
    });
    await h.open();
    return h;
  },
  act: (app, a) => app.perform(a),
  round: (app, actions) => Promise.all(actions.map((a) => app.perform(a))),
  observe: (app) => app.observe(),
  close: (app) => app.close(),
});

export default test<Act, Record<string, never>, { asr: typeof asrHost }>({
  id: "recovering-asr",
  maxSteps: 14,
  concurrency: 2,
  hosts: { asr: asrHost },
  choices(w): Choice<Act>[] {
    const s = w.snapshots.asr;
    if (s.closed) {
      return s.factoryPending
        ? [choice({ op: "releaseFactory" })]
        : [choice({ op: "close" })];
    }
    const out: Choice<Act>[] = [
      choice({ op: "sendPCM", samples: 1600 }, 4),
      choice({ op: "finalize" }, 2),
      choice({ op: "discardPending" }, 2),
      choice({ op: "finish" }),
      choice({ op: "close" }),
      choice({ op: "emitPartial", startMs: 0, endMs: 100, text: "hel" }),
      choice({ op: "emitFinal", startMs: 0, endMs: 100, text: "hello" }, 2),
      choice({ op: "emitFinal", startMs: 100, endMs: 200, text: "world" }, 2),
      choice({ op: "emitProgress", committedMs: 100 }, 2),
      choice({ op: "emitFinalizationAck", endMs: 100 }, 2),
      choice({ op: "emitUtteranceEnd", endMs: 100 }),
      choice({ op: "streamFail", recoverable: true }, 2),
      choice({ op: "streamEnd" }),
      choice({ op: "armNextSendError", recoverable: true }, 2),
      choice({ op: "armNextFinalizeError", recoverable: true }),
      choice({ op: "armNextFinishError", recoverable: true }),
      choice({ op: "advance", ms: 2_500 }),
      choice({ op: "advance", ms: 11_000 }),
    ];
    if (!s.factoryPending) {
      out.push(choice({ op: "holdFactory", hold: true }));
    } else {
      out.push(choice({ op: "releaseFactory" }, 3));
    }
    return out;
  },
  act(w, a) {
    w.hosts.asr.send(a);
  },
  check(w) {
    const s = w.snapshots.asr;
    expect(s.bufferedSamples, "buffered-matches-chunks").toEqual(
      s.chunkSampleSum,
    );
    assert(
      s.committedSamples <= s.totalSamples,
      "committed-within-total",
      `committed=${s.committedSamples} > total=${s.totalSamples}`,
    );
    assert(!s.duplicateFinal, "no-duplicate-finals");
    assert(!s.postDiscardLeak, "no-post-discard-events");
    assert(!s.nonMonotonicProgress, "monotonic-progress");
    assert(!s.badProgressOrigin, "progress-starts-at-zero");
    assert(!s.nonContiguousReplay, "replayed-pcm-contiguous");
    if (s.closed && !s.factoryPending) {
      expect(s.openStreamCount, "all-streams-closed-after-close").toEqual(0);
    } else if (!s.closed && !s.factoryPending) {
      assert(
        s.openStreamCount <= 1,
        "at-most-one-open-stream",
        `openStreamCount=${s.openStreamCount}`,
      );
    }
  },
});
