import {
  meetingTranscriptCues,
  meetingTranscriptTurns,
} from "./meeting-transcript-text";

export interface TranscriptEditSegment {
  id: string;
  text: string;
  start: number;
  end: number;
}

/** Turns with usable time ranges are the only units that can be exported. */
export function transcriptEditSegments(
  markdown: string,
): TranscriptEditSegment[] {
  const turns = meetingTranscriptTurns(markdown);
  const cues = meetingTranscriptCues(markdown);
  return turns.flatMap((text, index) => {
    const cue = cues[index];
    if (!cue || cue.end <= cue.start) return [];
    return [{ id: `utterance-${index + 1}`, text, ...cue }];
  });
}

export function updateTranscriptBoundary(
  segment: TranscriptEditSegment,
  boundary: "start" | "end",
  value: number,
  duration?: number,
): TranscriptEditSegment {
  const upper =
    Number.isFinite(duration) && duration !== undefined
      ? Math.max(duration, 0)
      : Number.POSITIVE_INFINITY;
  const next = Math.min(Math.max(Number.isFinite(value) ? value : 0, 0), upper);
  if (boundary === "start") {
    return { ...segment, start: Math.min(next, segment.end - 0.01) };
  }
  return { ...segment, end: Math.max(next, segment.start + 0.01) };
}

export function moveTranscriptSegment(
  segments: readonly TranscriptEditSegment[],
  index: number,
  direction: -1 | 1,
): TranscriptEditSegment[] {
  const nextIndex = index + direction;
  if (
    index < 0 ||
    index >= segments.length ||
    nextIndex < 0 ||
    nextIndex >= segments.length
  ) {
    return [...segments];
  }
  const next = [...segments];
  const [segment] = next.splice(index, 1);
  if (!segment) return next;
  next.splice(nextIndex, 0, segment);
  return next;
}

export function formatEditTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return "0:00.000";
  const totalMilliseconds = Math.max(0, Math.round(seconds * 1000));
  const whole = Math.floor(totalMilliseconds / 1000);
  const milliseconds = totalMilliseconds % 1000;
  const hours = Math.floor(whole / 3600);
  const minutes = Math.floor((whole % 3600) / 60);
  const rest = whole % 60;
  const clock = hours
    ? `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}:${String(rest).padStart(2, "0")}`
    : `${String(minutes).padStart(2, "0")}:${String(rest).padStart(2, "0")}`;
  return `${clock}.${String(milliseconds).padStart(3, "0")}`;
}

/** Makes a WebVTT whose clocks follow the reordered, trimmed audio output. */
export function buildTranscriptWebVtt(
  segments: readonly TranscriptEditSegment[],
): string {
  let cursor = 0;
  const cues = segments.flatMap((segment, index) => {
    const length = Math.max(0, segment.end - segment.start);
    if (length <= 0) return [];
    const start = cursor;
    cursor += length;
    return [
      `${index + 1}\n${formatEditTime(start)} --> ${formatEditTime(cursor)}\n${segment.text}`,
    ];
  });
  return `WEBVTT\n\n${cues.join("\n\n")}\n`;
}

/** Captions for auditioning against the untouched source track. */
export function buildSourceTranscriptWebVtt(
  segments: readonly TranscriptEditSegment[],
): string {
  const cues = segments.flatMap((segment, index) => {
    if (segment.end <= segment.start) return [];
    return [
      `${index + 1}\n${formatEditTime(segment.start)} --> ${formatEditTime(segment.end)}\n${segment.text}`,
    ];
  });
  return `WEBVTT\n\n${cues.join("\n\n")}\n`;
}

export interface DecodedAudioLike {
  numberOfChannels: number;
  duration: number;
  sampleRate: number;
  getChannelData(channel: number): Float32Array;
}

/**
 * Encodes selected decoded frames as a standalone PCM WAV. This creates a
 * derived local file and never writes to the source recording.
 */
export function encodeSelectedWav(
  audio: DecodedAudioLike,
  segments: readonly TranscriptEditSegment[],
): Blob {
  const sampleRate = audio.sampleRate;
  const channels = Math.max(1, Math.min(audio.numberOfChannels, 32));
  const sourceFrames = Math.max(0, Math.ceil(audio.duration * sampleRate));
  const chunks: Float32Array[] = [];
  let frameCount = 0;
  for (const segment of segments) {
    const start = Math.min(
      sourceFrames,
      Math.max(0, Math.floor(segment.start * sampleRate)),
    );
    const end = Math.min(
      sourceFrames,
      Math.max(start, Math.ceil(segment.end * sampleRate)),
    );
    if (end <= start) continue;
    const frames = end - start;
    const chunk = new Float32Array(frames * channels);
    for (let frame = 0; frame < frames; frame += 1) {
      for (let channel = 0; channel < channels; channel += 1) {
        const source = audio.getChannelData(
          Math.min(channel, audio.numberOfChannels - 1),
        );
        chunk[frame * channels + channel] = source[start + frame] ?? 0;
      }
    }
    chunks.push(chunk);
    frameCount += frames;
  }

  const bytesPerSample = 2;
  const blockAlign = channels * bytesPerSample;
  const dataSize = frameCount * blockAlign;
  const buffer = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buffer);
  writeAscii(view, 0, "RIFF");
  view.setUint32(4, 36 + dataSize, true);
  writeAscii(view, 8, "WAVE");
  writeAscii(view, 12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, channels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * blockAlign, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, 16, true);
  writeAscii(view, 36, "data");
  view.setUint32(40, dataSize, true);

  let offset = 44;
  for (const chunk of chunks) {
    for (const sample of chunk) {
      const clipped = Math.max(-1, Math.min(1, sample));
      view.setInt16(
        offset,
        clipped < 0 ? clipped * 0x8000 : clipped * 0x7fff,
        true,
      );
      offset += 2;
    }
  }
  return new Blob([buffer], { type: "audio/wav" });
}

export function segmentDuration(segment: TranscriptEditSegment): number {
  return Math.max(0, segment.end - segment.start);
}

function writeAscii(view: DataView, offset: number, value: string) {
  for (let index = 0; index < value.length; index += 1) {
    view.setUint8(offset + index, value.charCodeAt(index));
  }
}
