import { pauseBotFmForExclusiveAudio } from "@/features/bot-fm/store";
import { createVoiceCompanionClient } from "@/features/voice-companion/api";
import {
  bytesToBase64,
  encodeMonoPcm16Wav,
} from "@/features/voice-companion/wav-utils";

export const MAX_VOICE_CAPTURE_SECONDS = 15;
const TARGET_SAMPLE_RATE_HZ = 16_000;

export type LocalVoiceCaptureErrorCode =
  | "unsupported"
  | "permission_denied"
  | "engine_unavailable"
  | "empty_transcript";

export interface LocalVoiceCaptureResult {
  readonly ok: boolean;
  readonly transcript?: string;
  readonly errorCode?: LocalVoiceCaptureErrorCode;
}

export interface LocalVoiceRecorderSession {
  readonly stop: () => Promise<LocalVoiceCaptureResult>;
  readonly cancel: () => void;
}

function mixDownToMono(buffer: AudioBuffer): Float32Array {
  const channelCount = buffer.numberOfChannels;
  const length = buffer.length;
  if (channelCount <= 1) {
    return buffer.getChannelData(0);
  }
  const mixed = new Float32Array(length);
  for (let ch = 0; ch < channelCount; ch += 1) {
    const channelData = buffer.getChannelData(ch);
    for (let i = 0; i < length; i += 1) {
      mixed[i] = (mixed[i] ?? 0) + (channelData[i] ?? 0) / channelCount;
    }
  }
  return mixed;
}

/** Resamples mono Float32 PCM to 16 kHz linear interpolation for local ASR. */
export function resampleMonoTo16k(
  samples: Float32Array,
  sourceRateHz: number,
): Float32Array {
  if (sourceRateHz === TARGET_SAMPLE_RATE_HZ || samples.length === 0) {
    return samples;
  }
  const ratio = sourceRateHz / TARGET_SAMPLE_RATE_HZ;
  const outputLength = Math.max(1, Math.round(samples.length / ratio));
  const out = new Float32Array(outputLength);
  for (let i = 0; i < outputLength; i += 1) {
    const pos = i * ratio;
    const left = Math.floor(pos);
    const right = Math.min(samples.length - 1, left + 1);
    const frac = pos - left;
    out[i] = (samples[left] ?? 0) * (1 - frac) + (samples[right] ?? 0) * frac;
  }
  return out;
}

export function isLocalVoiceRecordingSupported(): boolean {
  return (
    typeof navigator !== "undefined" &&
    typeof navigator.mediaDevices?.getUserMedia === "function" &&
    typeof MediaRecorder !== "undefined" &&
    typeof AudioContext !== "undefined"
  );
}

/**
 * Starts a local-only 15-second voice note capture. Audio is converted in the
 * browser to 16 kHz mono 16-bit PCM WAV (~480 KB max) and sent strictly to the
 * local `/v1/voice-companion/audio/transcribe` endpoint. Never routes to cloud.
 */
export async function startLocalVoiceCapture(options: {
  readonly language?: string;
}): Promise<
  | { readonly started: true; readonly session: LocalVoiceRecorderSession }
  | { readonly started: false; readonly errorCode: LocalVoiceCaptureErrorCode }
> {
  if (!isLocalVoiceRecordingSupported()) {
    return { errorCode: "unsupported", started: false };
  }

  pauseBotFmForExclusiveAudio();

  let stream: MediaStream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  } catch {
    return { errorCode: "permission_denied", started: false };
  }

  const chunks: Blob[] = [];
  let recorder: MediaRecorder;
  try {
    recorder = new MediaRecorder(stream);
  } catch {
    stopStreamTracks(stream);
    return { errorCode: "unsupported", started: false };
  }

  recorder.ondataavailable = (event: BlobEvent) => {
    if (event.data && event.data.size > 0) {
      chunks.push(event.data);
    }
  };

  let cancelled = false;
  let finished = false;
  let stopPromise: Promise<LocalVoiceCaptureResult> | null = null;

  const stop = (): Promise<LocalVoiceCaptureResult> => {
    if (stopPromise) return stopPromise;
    stopPromise = new Promise<LocalVoiceCaptureResult>((resolve) => {
      const finalize = async () => {
        if (finished) return;
        finished = true;
        stopStreamTracks(stream);
        if (cancelled) {
          resolve({ errorCode: "empty_transcript", ok: false });
          return;
        }
        try {
          const blob = new Blob(chunks, {
            type: recorder.mimeType || "audio/webm",
          });
          const arrayBuffer = await blob.arrayBuffer();
          const audioContext = new AudioContext();
          try {
            const decoded = await audioContext.decodeAudioData(
              arrayBuffer.slice(0),
            );
            const mono = mixDownToMono(decoded);
            const maxSamples =
              MAX_VOICE_CAPTURE_SECONDS * TARGET_SAMPLE_RATE_HZ;
            const resampled = resampleMonoTo16k(mono, decoded.sampleRate).slice(
              0,
              maxSamples,
            );
            const wavBytes = encodeMonoPcm16Wav(
              resampled,
              TARGET_SAMPLE_RATE_HZ,
            );
            const audioWavBase64 = bytesToBase64(wavBytes);
            const client = createVoiceCompanionClient();
            const response = await client.transcribeAudio({
              audio_wav_base64: audioWavBase64,
              language: options.language,
              mime_type: "audio/wav",
            });
            const transcript = (response.transcript ?? "").trim();
            if (!transcript) {
              resolve({ errorCode: "empty_transcript", ok: false });
              return;
            }
            resolve({ ok: true, transcript });
          } finally {
            await audioContext.close().catch(() => {});
          }
        } catch {
          resolve({ errorCode: "engine_unavailable", ok: false });
        }
      };

      recorder.onstop = () => {
        void finalize();
      };
      recorder.onerror = () => {
        void finalize();
      };
      if (recorder.state !== "inactive") {
        recorder.stop();
      } else {
        void finalize();
      }
    });
    return stopPromise;
  };

  const cancel = () => {
    cancelled = true;
    if (recorder.state !== "inactive") {
      try {
        recorder.stop();
      } catch {
        // Ignore recorder state races on teardown.
      }
    }
    stopStreamTracks(stream);
  };

  recorder.start();
  return { session: { cancel, stop }, started: true };
}

function stopStreamTracks(stream: MediaStream): void {
  for (const track of stream.getTracks()) {
    try {
      track.stop();
    } catch {
      // Ignore track stop failures during cleanup.
    }
  }
}
