import { expect, it, vi } from "vitest";
import {
  DictationTtsController,
  type DictationTtsAudioSink,
} from "./dictation-tts.js";

it.each(["stream", "batch"])(
  "keeps newer %s audio when a superseded capture resolves",
  async (path) => {
    let release!: () => void;
    const oldCapture = new Promise<void>((resolve) => {
      release = resolve;
    });
    const queued: number[] = [];
    const sink: DictationTtsAudioSink = {
      queuedDuration: 0,
      captureFrame: async (frame) => {
        queued.push(frame.data[0]!);
        if (frame.data[0] === 101) await oldCapture;
      },
      clearQueue: () => {
        queued.length = 0;
      },
      waitForPlayout: async () => undefined,
      close: async () => undefined,
    };
    let sample = 101;
    const synthesize = async () => ({
      pcm: new Int16Array(480).fill(sample),
      sampleRate: 24_000,
    });
    const controller = new DictationTtsController({
      synthesize,
      ...(path === "stream"
        ? {
            synthesizeStream: async function* () {
              yield await synthesize();
            },
          }
        : {}),
      publishTrack: async () => sink,
    });
    const request = { messageId: "same-message", text: "A short reply." };
    const old = controller.speak(request);
    await vi.waitFor(() => expect(queued).toEqual([101]));
    sample = 202;
    await controller.speak(request);
    expect(queued).toEqual([202]);
    release();
    await old;
    expect(queued).toEqual([202]);
    await controller.close();
  },
);
