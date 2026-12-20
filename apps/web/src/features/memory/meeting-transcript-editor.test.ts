import { describe, expect, it } from "vitest";

import {
  buildSourceTranscriptWebVtt,
  buildTranscriptWebVtt,
  encodeSelectedWav,
  formatEditTime,
  moveTranscriptSegment,
  transcriptEditSegments,
  updateTranscriptBoundary,
} from "./meeting-transcript-editor";

const transcript = [
  "# Synthetic recording",
  "",
  "[00:00:01 - 00:00:03] Speaker 1 Welcome to the review.",
  "",
  "[00:00:05 - 00:00:08] Speaker 2 Keep the shorter cut.",
  "",
  "[00:00:10 - 00:00:11] Speaker 1 Ship it.",
].join("\n");

describe("meeting transcript editor model", () => {
  it("selects only timestamped utterances and keeps their text", () => {
    expect(transcriptEditSegments(transcript)).toEqual([
      {
        end: 3,
        id: "utterance-1",
        start: 1,
        text: "Speaker 1: Welcome to the review.",
      },
      {
        end: 8,
        id: "utterance-2",
        start: 5,
        text: "Speaker 2: Keep the shorter cut.",
      },
      { end: 11, id: "utterance-3", start: 10, text: "Speaker 1: Ship it." },
    ]);
  });

  it("clamps boundary edits and preserves a positive utterance", () => {
    const segment = transcriptEditSegments(transcript)[0]!;
    expect(updateTranscriptBoundary(segment, "start", -4, 20).start).toBe(0);
    expect(updateTranscriptBoundary(segment, "start", 9, 20).start).toBe(2.99);
    expect(updateTranscriptBoundary(segment, "end", 40, 20).end).toBe(20);
    expect(updateTranscriptBoundary(segment, "end", 0, 20).end).toBe(1.01);
  });

  it("reorders segments without mutating the source list", () => {
    const segments = transcriptEditSegments(transcript);
    const moved = moveTranscriptSegment(segments, 2, -1);
    expect(moved.map((segment) => segment.id)).toEqual([
      "utterance-1",
      "utterance-3",
      "utterance-2",
    ]);
    expect(segments.map((segment) => segment.id)).toEqual([
      "utterance-1",
      "utterance-2",
      "utterance-3",
    ]);
  });

  it("writes aligned WebVTT clocks after trimming and reordering", () => {
    const segments = transcriptEditSegments(transcript);
    const selected = [
      { ...segments[2]!, start: 10.25 },
      { ...segments[0]!, end: 2.5 },
    ];
    expect(formatEditTime(3661.25)).toBe("01:01:01.250");
    expect(formatEditTime(1.9999)).toBe("00:02.000");
    expect(buildTranscriptWebVtt(selected)).toBe(
      [
        "WEBVTT",
        "",
        "1",
        "00:00.000 --> 00:00.750",
        "Speaker 1: Ship it.",
        "",
        "2",
        "00:00.750 --> 00:02.250",
        "Speaker 1: Welcome to the review.",
        "",
      ].join("\n"),
    );
    expect(buildSourceTranscriptWebVtt(selected)).toContain(
      "00:10.250 --> 00:11.000",
    );
  });

  it("encodes selected PCM frames as a derived WAV", async () => {
    const blob = encodeSelectedWav(
      {
        numberOfChannels: 1,
        duration: 1,
        sampleRate: 4,
        getChannelData: () => new Float32Array([-1, -0.5, 0.5, 1]),
      },
      [{ id: "a", start: 0.25, end: 0.75, text: "selected" }],
    );
    expect(blob.type).toBe("audio/wav");
    expect(blob.size).toBe(48);
    const bytes = new Uint8Array(await blob.arrayBuffer());
    expect(String.fromCharCode(...bytes.slice(0, 4))).toBe("RIFF");
    expect(bytes[44]).toBe(0);
    expect(bytes[45]).toBe(192);
  });
});
