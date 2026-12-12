import {
  assert,
  choice,
  expect,
  host,
  test,
  type Choice,
} from "@anomaly/tear/mbt";

import {
  AcousticTurnController,
  type TurnControllerEvent,
} from "./turn-controller.js";

type Act =
  | { op: "pushAudio"; samples: number }
  | { op: "vadSpeech"; deltaMs: number }
  | { op: "vadSilence"; deltaMs: number }
  | { op: "transcript"; text: string; isFinal: boolean; coverLatest: boolean }
  | { op: "finalizationAck" }
  | { op: "flushOnMute"; supportsFinalize: boolean }
  | { op: "reset" }
  | { op: "resolveEot"; id: number; score: number }
  | { op: "rejectEot"; id: number };

interface Reply {
  op: string;
  events: string[];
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

interface PendingEot {
  readonly id: number;
  readonly snapshot: Int16Array;
  readonly expectedTail: Int16Array;
  readonly deferred: Deferred<number>;
  settled: boolean;
}

interface Snap {
  readonly inTurn: boolean;
  readonly pendingEots: number;
  readonly emptyCommit: boolean;
  readonly commitWhileIdle: boolean;
  readonly doubleCommitInTurn: boolean;
  readonly nonFinalCommitWhenRequired: boolean;
  readonly ringMismatch: boolean;
  readonly commitsTotal: number;
}

const ROLLING_WINDOW_SAMPLES = 19_200;

class TurnHarness {
  readonly controller: AcousticTurnController;
  sampleClock = 0;
  nextSampleVal = 1;
  readonly audioHistory: number[] = [];
  nextEotId = 1;
  readonly pendingEots: PendingEot[] = [];
  readonly inflightVad: Promise<TurnControllerEvent[]>[] = [];

  // Observed contract violation flags (not shadow state)
  emptyCommit = false;
  commitWhileIdle = false;
  doubleCommitInTurn = false;
  nonFinalCommitWhenRequired = false;
  ringMismatch = false;
  commitsInCurrentTurn = 0;
  commitsTotal = 0;
  lastSpeechSample = 0;
  sawFreshFinalForTurn = false;

  constructor() {
    this.controller = new AcousticTurnController({
      requireFinalForCommit: true,
      preemptSilenceMs: 100,
      fastCommitSilenceMs: 150,
      mediumCommitSilenceMs: 300,
      patientCommitSilenceMs: 500,
      maxAsrWaitMs: 1_000,
      eotDetector: {
        predict: (pcm) => {
          const expectedLen = Math.min(
            this.audioHistory.length,
            ROLLING_WINDOW_SAMPLES,
          );
          const expected = Int16Array.from(
            this.audioHistory.slice(this.audioHistory.length - expectedLen),
          );
          if (pcm.length !== expected.length) {
            this.ringMismatch = true;
          } else {
            for (let i = 0; i < pcm.length; i += 1) {
              if (pcm[i] !== expected[i]) {
                this.ringMismatch = true;
                break;
              }
            }
          }
          const deferred = createDeferred<number>();
          this.pendingEots.push({
            id: this.nextEotId++,
            snapshot: pcm,
            expectedTail: expected,
            deferred,
            settled: false,
          });
          return deferred.promise;
        },
      },
    });
  }

  private recordEvents(
    wasInTurn: boolean,
    source: string,
    events: TurnControllerEvent[],
  ): string[] {
    const names: string[] = [];
    for (const ev of events) {
      names.push(ev.type);
      if (ev.type === "speech_started") {
        this.commitsInCurrentTurn = 0;
      }
      if (ev.type === "commit") {
        this.commitsTotal += 1;
        this.commitsInCurrentTurn += 1;
        if (!ev.transcript.trim()) this.emptyCommit = true;
        if (!wasInTurn) this.commitWhileIdle = true;
        if (this.commitsInCurrentTurn > 1) this.doubleCommitInTurn = true;
        if (
          (source === "vad" || source === "transcript") &&
          !this.sawFreshFinalForTurn
        ) {
          this.nonFinalCommitWhenRequired = true;
        }
        this.sawFreshFinalForTurn = false;
      }
      if (ev.type === "asr_timeout") {
        if (!wasInTurn) this.commitWhileIdle = true;
        this.sawFreshFinalForTurn = false;
      }
    }
    return names;
  }

  private async settle(): Promise<void> {
    for (let i = 0; i < 4; i += 1) {
      await Promise.resolve();
    }
  }

  async perform(a: Act): Promise<Reply> {
    const wasInTurn = this.controller.inTurn;
    switch (a.op) {
      case "pushAudio": {
        const frame = new Int16Array(a.samples);
        for (let i = 0; i < a.samples; i += 1) {
          const v = (this.nextSampleVal++ & 0x3fff) - 0x1fff;
          frame[i] = v;
          this.audioHistory.push(v);
        }
        if (this.audioHistory.length > ROLLING_WINDOW_SAMPLES * 2) {
          this.audioHistory.splice(
            0,
            this.audioHistory.length - ROLLING_WINDOW_SAMPLES,
          );
        }
        this.controller.pushAudio16k(frame);
        return { op: "pushAudio", events: [] };
      }
      case "vadSpeech": {
        this.sampleClock += a.deltaMs * 16;
        this.lastSpeechSample = this.sampleClock;
        this.sawFreshFinalForTurn = false;
        const evs = await this.controller.onVadActivity({
          speech: true,
          throughSample: this.sampleClock,
          levelDb: -20,
          probability: 0.9,
        });
        return {
          op: "vadSpeech",
          events: this.recordEvents(wasInTurn, "vad", evs),
        };
      }
      case "vadSilence": {
        this.sampleClock += a.deltaMs * 16;
        const p = this.controller.onVadActivity({
          speech: false,
          throughSample: this.sampleClock,
          levelDb: -60,
          probability: 0.05,
        });
        let settledEvs: TurnControllerEvent[] | undefined;
        void p.then((evs) => {
          settledEvs = evs;
          this.recordEvents(wasInTurn, "vad", evs);
        });
        this.inflightVad.push(p);
        await this.settle();
        return {
          op: "vadSilence",
          events: settledEvs ? settledEvs.map((e) => e.type) : ["pending_eot"],
        };
      }
      case "transcript": {
        const endOffsetMs = a.coverLatest
          ? this.sampleClock / 16
          : Math.max(0, this.lastSpeechSample / 16 - 50);
        if (
          a.isFinal &&
          endOffsetMs * 16 >= this.lastSpeechSample &&
          a.text.trim()
        ) {
          this.sawFreshFinalForTurn = true;
        }
        const evs = this.controller.onTranscript(a.text, {
          isFinal: a.isFinal,
          endOffsetMs,
        });
        return {
          op: "transcript",
          events: this.recordEvents(wasInTurn, "transcript", evs),
        };
      }
      case "finalizationAck": {
        const evs = this.controller.onFinalizationAck();
        return {
          op: "finalizationAck",
          events: this.recordEvents(wasInTurn, "ack", evs),
        };
      }
      case "flushOnMute": {
        const evs = this.controller.flushOnMute({
          supportsFinalize: a.supportsFinalize,
        });
        return {
          op: "flushOnMute",
          events: this.recordEvents(wasInTurn, "flush", evs),
        };
      }
      case "reset": {
        this.controller.reset();
        this.sawFreshFinalForTurn = false;
        this.commitsInCurrentTurn = 0;
        return { op: "reset", events: [] };
      }
      case "resolveEot": {
        const item = this.pendingEots.find((e) => e.id === a.id && !e.settled);
        if (!item) return { op: "resolveEot", events: [] };
        item.settled = true;
        item.deferred.resolve(a.score);
        await this.settle();
        return { op: "resolveEot", events: [] };
      }
      case "rejectEot": {
        const item = this.pendingEots.find((e) => e.id === a.id && !e.settled);
        if (!item) return { op: "rejectEot", events: [] };
        item.settled = true;
        item.deferred.reject(new Error("eot boom"));
        await this.settle();
        return { op: "rejectEot", events: [] };
      }
    }
  }

  observe(): Snap {
    return {
      inTurn: this.controller.inTurn,
      pendingEots: this.pendingEots.filter((e) => !e.settled).length,
      emptyCommit: this.emptyCommit,
      commitWhileIdle: this.commitWhileIdle,
      doubleCommitInTurn: this.doubleCommitInTurn,
      nonFinalCommitWhenRequired: this.nonFinalCommitWhenRequired,
      ringMismatch: this.ringMismatch,
      commitsTotal: this.commitsTotal,
    };
  }

  close(): void {
    for (const e of this.pendingEots) {
      if (!e.settled) {
        e.settled = true;
        e.deferred.resolve(0.5);
      }
    }
  }
}

const turnHost = host<TurnHarness, Act, Reply, Snap>({
  open: () => new TurnHarness(),
  act: (app, a) => app.perform(a),
  observe: (app) => app.observe(),
  close: (app) => app.close(),
});

export default test<Act, Record<string, never>, { tc: typeof turnHost }>({
  id: "acoustic-turn-controller",
  maxSteps: 16,
  hosts: { tc: turnHost },
  choices(w): Choice<Act>[] {
    const app = w.apps.tc;
    const out: Choice<Act>[] = [
      choice({ op: "pushAudio", samples: 3_200 }, 2),
      choice({ op: "pushAudio", samples: 12_000 }),
      choice({ op: "vadSpeech", deltaMs: 100 }, 3),
      choice({ op: "vadSilence", deltaMs: 160 }, 3),
      choice({ op: "vadSilence", deltaMs: 600 }, 2),
      choice(
        { op: "transcript", text: "hello", isFinal: false, coverLatest: true },
        2,
      ),
      choice(
        {
          op: "transcript",
          text: "hello world",
          isFinal: true,
          coverLatest: true,
        },
        2,
      ),
      choice({
        op: "transcript",
        text: "stale",
        isFinal: true,
        coverLatest: false,
      }),
      choice({ op: "finalizationAck" }, 2),
      choice({ op: "flushOnMute", supportsFinalize: true }, 2),
      choice({ op: "flushOnMute", supportsFinalize: false }),
      choice({ op: "reset" }),
    ];
    for (const e of app.pendingEots) {
      if (!e.settled) {
        out.push(choice({ op: "resolveEot", id: e.id, score: 0.9 }, 3));
        out.push(choice({ op: "resolveEot", id: e.id, score: 0.2 }, 2));
        out.push(choice({ op: "rejectEot", id: e.id }));
      }
    }
    return out;
  },
  act(w, a) {
    w.hosts.tc.send(a);
  },
  check(w) {
    const s = w.snapshots.tc;
    assert(!s.emptyCommit, "no-empty-commit");
    assert(!s.commitWhileIdle, "no-commit-while-idle");
    assert(!s.doubleCommitInTurn, "no-double-commit-in-turn");
    assert(!s.nonFinalCommitWhenRequired, "require-final-honored");
    assert(!s.ringMismatch, "ring-buffer-matches-audio-tail");
    expect(s.commitsTotal >= 0, "commits-non-negative").toEqual(true);
  },
});
