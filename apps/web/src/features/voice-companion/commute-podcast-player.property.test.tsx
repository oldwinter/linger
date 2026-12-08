import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";

import { translate } from "@/i18n/language";

import { CommutePodcastPlayer } from "./commute-podcast-player";
import type { BriefingChapterManifest, BriefingSessionView } from "./types";
import { voiceCompanionStrings as m } from "./voice-companion.messages";

// Covers commit b06002dac (briefing-chapter-seek-lookup).

function buildChapters(
  durationsMs: readonly number[],
): BriefingChapterManifest[] {
  const chapters: BriefingChapterManifest[] = [];
  let cursor = 0;
  for (let index = 0; index < durationsMs.length; index += 1) {
    const durationMs = durationsMs[index]!;
    chapters.push({
      chapterId: `ch-${index}`,
      durationMs,
      endMs: cursor + durationMs,
      index,
      speaker: "Host",
      speakerRole: "podcast_host",
      startMs: cursor,
      text: `Chapter ${index} body`,
      title: `Chapter ${index}`,
      voiceProfileId: null,
    });
    cursor += durationMs;
  }
  return chapters;
}

function buildSession(
  chapters: readonly BriefingChapterManifest[],
  activeIndex: number,
  positionMs: number,
): BriefingSessionView {
  const totalDurationMs =
    chapters.length > 0 ? chapters[chapters.length - 1]!.endMs : 0;
  return {
    manifest: {
      audioFormat: "script_only",
      chapters,
      createdAt: "2026-10-01T07:30:00Z",
      generatedBy: "deterministic_fallback",
      id: "briefing-1",
      style: "solo",
      targetDurationSec: Math.max(1, Math.round(totalDurationMs / 1000)),
      title: "Morning Briefing",
      totalDurationMs,
      voiceProfiles: {
        anotherMeProfileId: null,
        coHostProfileId: null,
        hostProfileId: null,
      },
    },
    playback: {
      chapterIndex: activeIndex,
      kind: "paused",
      playbackRate: 1,
      positionMs,
      reason: "user_pause",
    },
  };
}

function expectedChapterForPosition(
  chapters: readonly BriefingChapterManifest[],
  positionMs: number,
): BriefingChapterManifest | null {
  if (chapters.length === 0) return null;
  const clamped = Math.max(0, positionMs);
  for (let i = 0; i < chapters.length; i += 1) {
    const ch = chapters[i]!;
    const isLast = i === chapters.length - 1;
    if (clamped >= ch.startMs && (clamped < ch.endMs || isLast)) {
      return ch;
    }
  }
  return chapters[chapters.length - 1] ?? null;
}

describe("CommutePodcastPlayer chapter seek lookup [b06002dac]", () => {
  afterEach(() => {
    cleanup();
  });

  it("resolves same-chapter and cross-chapter timeline seeks to the exact target chapter and relative offset", () => {
    const durationsArb = fc.array(fc.integer({ min: 1_000, max: 60_000 }), {
      maxLength: 6,
      minLength: 1,
    });

    const scenarioArb = durationsArb.chain((durations) => {
      const chapters = buildChapters(durations);
      const totalMs = chapters[chapters.length - 1]!.endMs;
      const boundaryPositions = chapters.flatMap((ch) => [
        ch.startMs,
        Math.max(0, ch.endMs - 1),
        ch.endMs,
      ]);
      return fc.record({
        activeIndex: fc.integer({ min: 0, max: chapters.length - 1 }),
        chapters: fc.constant(chapters),
        seekMs: fc.oneof(
          fc.constantFrom(0, totalMs, ...boundaryPositions),
          fc.integer({ min: 0, max: totalMs }),
        ),
      });
    });

    fc.assert(
      fc.property(scenarioArb, ({ activeIndex, chapters, seekMs }) => {
        cleanup();
        const onControlPlayback = vi.fn();
        const initialPos = seekMs === 0 ? 1 : 0;
        const initialSession = buildSession(chapters, activeIndex, initialPos);

        const { rerender } = render(
          <CommutePodcastPlayer
            onControlPlayback={onControlPlayback}
            onGenerateBriefing={vi.fn()}
            session={initialSession}
          />,
        );

        const scrubber = screen.getByLabelText<HTMLInputElement>(
          translate(m.scrubberLabel),
        );
        const audio = screen.getByTestId<HTMLAudioElement>(
          "briefing-chapter-audio",
        );

        // Set a sentinel currentTime so we detect whether the seek wrote it
        audio.currentTime = 999;

        fireEvent.change(scrubber, { target: { value: String(seekMs) } });

        const targetChapter = expectedChapterForPosition(chapters, seekMs)!;
        expect(targetChapter).not.toBeNull();
        expect(chapters).toContain(targetChapter);

        // Verify seek command emitted with exact positionMs
        expect(onControlPlayback).toHaveBeenCalledWith("briefing-1", {
          action: "seek",
          positionMs: seekMs,
        });

        const expectedOffsetSec = Math.max(
          0,
          (seekMs - targetChapter.startMs) / 1_000,
        );

        if (targetChapter.index === activeIndex) {
          // Same-chapter seek applies currentTime immediately
          expect(audio.currentTime).toBeCloseTo(expectedOffsetSec, 5);
        } else {
          // Cross-chapter seek defers currentTime until target chapter loads
          expect(audio.currentTime).toBe(999);

          rerender(
            <CommutePodcastPlayer
              onControlPlayback={onControlPlayback}
              onGenerateBriefing={vi.fn()}
              session={buildSession(chapters, targetChapter.index, seekMs)}
            />,
          );
          fireEvent.loadedMetadata(audio);

          const clampedOffsetSec = Math.min(
            expectedOffsetSec,
            targetChapter.durationMs / 1_000,
          );
          expect(audio.currentTime).toBeCloseTo(clampedOffsetSec, 5);
        }
      }),
      { numRuns: 35 },
    );
  });

  it("handles empty chapter lists gracefully on seek without throwing", () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 5_000 }), (seekMs) => {
        cleanup();
        const onControlPlayback = vi.fn();
        const emptySession: BriefingSessionView = {
          ...buildSession([], 0, 0),
          manifest: {
            ...buildSession([], 0, 0).manifest,
            totalDurationMs: 5_000,
          },
        };

        render(
          <CommutePodcastPlayer
            onControlPlayback={onControlPlayback}
            onGenerateBriefing={vi.fn()}
            session={emptySession}
          />,
        );

        const scrubber = screen.getByLabelText<HTMLInputElement>(
          translate(m.scrubberLabel),
        );
        fireEvent.change(scrubber, { target: { value: String(seekMs) } });
        expect(onControlPlayback).toHaveBeenCalledWith("briefing-1", {
          action: "seek",
          positionMs: seekMs,
        });
      }),
      { numRuns: 10 },
    );
  });
});
