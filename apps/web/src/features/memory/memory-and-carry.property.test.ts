import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TeamHubError } from "@/features/teamhub/teamhub-error";
import { translate } from "@/i18n/language";

import {
  carriedMeetingFromLeave,
  carriedMeetingSnapshot,
  carryMeeting,
  currentMeetingPlaybackSession,
  releaseCarriedMeeting,
  resetMeetingPlaybackSession,
  type CarriedMeeting,
} from "./meeting-carry";
import {
  DEFAULT_MEETING_PLAYBACK_RATE,
  MEETING_PLAYBACK_RATES,
} from "./meeting-playback-speed";
import { formatMeetingArtifactError } from "./meeting-reader";
import { meetingsMessages as m } from "./meetings.messages";

// Covers commits:
// - a592335e3 (meeting-artifact-error-code-sanitization)
// - 399bc3631 (meeting-carry-session-fencing-and-disposal, carried-meeting-leave-validation)

const RAW_UPPER_SNAKE = /^[A-Z][A-Z0-9_]{1,}$/u;

describe("formatMeetingArtifactError code sanitization [a592335e3]", () => {
  const upperSnakeCodeArb = fc.oneof(
    fc.constantFrom(
      "NOT_FOUND",
      "RESOURCE_NOT_FOUND",
      "INTERNAL_ERROR",
      "FORBIDDEN",
      "BAD_GATEWAY",
      "ARTIFACT_UNAVAILABLE",
    ),
    fc.stringMatching(/^[A-Z][A-Z0-9_]{2,20}$/),
  );

  const errorInputArb = fc.oneof(
    fc.constant(null),
    fc.constant(undefined),
    fc.integer(),
    fc.string({ maxLength: 32 }),
    fc.record({ bad: fc.boolean() }),
    fc
      .tuple(
        fc.constantFrom(400, 403, 404, 409, 500, 502, 503),
        upperSnakeCodeArb,
        fc.oneof(
          fc.constant(""),
          upperSnakeCodeArb,
          fc.constant("Human readable server explanation"),
        ),
      )
      .map(
        ([status, code, serverMessage]) =>
          new TeamHubError({
            code,
            message: serverMessage || code,
            serverMessage,
            status,
          }),
      ),
    fc
      .oneof(
        fc.constant(""),
        fc.constant("   "),
        upperSnakeCodeArb,
        fc.constantFrom("Network timed out", "Unable to open audio stream"),
      )
      .map((msg) => new Error(msg)),
  );

  it("never throws, always returns a non-empty string, never leaks UPPER_SNAKE_CASE codes, and maps 404/NOT_FOUND per variant", () => {
    fc.assert(
      fc.property(
        errorInputArb,
        fc.constantFrom("document" as const, "player" as const),
        fc.constantFrom("load" as const, "download" as const),
        (failure, variant, action) => {
          const text = formatMeetingArtifactError(failure, variant, action);
          expect(typeof text).toBe("string");
          expect(text.trim().length).toBeGreaterThan(0);
          expect(RAW_UPPER_SNAKE.test(text.trim())).toBe(false);

          const isNotFound =
            (failure instanceof TeamHubError &&
              (failure.status === 404 ||
                failure.code.trim().toUpperCase() === "NOT_FOUND" ||
                failure.code.trim().toUpperCase() === "RESOURCE_NOT_FOUND")) ||
            (failure instanceof Error &&
              (failure.message.trim() === "NOT_FOUND" ||
                failure.message.trim() === "RESOURCE_NOT_FOUND"));

          if (isNotFound) {
            expect(text).toBe(
              translate(
                variant === "player" ? m.recordingNotFound : m.fileNotFound,
              ),
            );
          }
        },
      ),
      { numRuns: 150 },
    );
  });
});

describe("meeting-carry session fencing and single-disposal invariants [399bc3631]", () => {
  afterEach(() => {
    resetMeetingPlaybackSession();
  });

  type CarryOp =
    | { kind: "capture" }
    | { kind: "carry"; sessionIdx: number }
    | { kind: "release" }
    | { kind: "reset" };

  const opArb: fc.Arbitrary<CarryOp> = fc.oneof(
    fc.constant({ kind: "capture" as const }),
    fc.record({
      kind: fc.constant("carry" as const),
      sessionIdx: fc.integer({ min: 0, max: 6 }),
    }),
    fc.constant({ kind: "release" as const }),
    fc.constant({ kind: "reset" as const }),
  );

  it("rejects stale session tokens without replacing active meeting and invokes dispose() exactly once per accepted meeting", () => {
    fc.assert(
      fc.property(fc.array(opArb, { minLength: 1, maxLength: 35 }), (ops) => {
        resetMeetingPlaybackSession();
        const capturedSessions: symbol[] = [currentMeetingPlaybackSession()];
        const accepted: { dispose: ReturnType<typeof vi.fn>; id: string }[] =
          [];
        let activeId: string | undefined;
        let nextMeetingSeq = 0;

        for (const op of ops) {
          if (op.kind === "capture") {
            capturedSessions.push(currentMeetingPlaybackSession());
          } else if (op.kind === "carry") {
            const session =
              capturedSessions[op.sessionIdx % capturedSessions.length]!;
            const isCurrent = session === currentMeetingPlaybackSession();
            const id = `meeting-${nextMeetingSeq++}`;
            const dispose = vi.fn();
            const meeting: CarriedMeeting = {
              dispose,
              filename: `${id}.mp3`,
              href: `/t/t1/library/meetings/${id}`,
              mediaType: "audio/mpeg",
              meetingId: id,
              rate: 1,
              seconds: 10,
              src: `blob:${id}`,
              title: id,
            };

            const ok = carryMeeting(meeting, session);
            expect(ok).toBe(isCurrent);
            if (isCurrent) {
              accepted.push({ dispose, id });
              activeId = id;
              expect(carriedMeetingSnapshot()?.meetingId).toBe(id);
            } else {
              // Rejected stale carry never installs or disposes the active meeting
              expect(dispose).not.toHaveBeenCalled();
              expect(carriedMeetingSnapshot()?.meetingId).toBe(activeId);
            }
          } else if (op.kind === "release") {
            releaseCarriedMeeting();
            activeId = undefined;
            expect(carriedMeetingSnapshot()).toBeUndefined();
          } else {
            resetMeetingPlaybackSession();
            activeId = undefined;
            expect(carriedMeetingSnapshot()).toBeUndefined();
          }

          // Every previously accepted non-active meeting was disposed exactly once; active meeting 0 times
          for (const entry of accepted) {
            expect(entry.dispose).toHaveBeenCalledTimes(
              entry.id === activeId ? 0 : 1,
            );
          }
        }

        resetMeetingPlaybackSession();
        expect(carriedMeetingSnapshot()).toBeUndefined();
        for (const entry of accepted) {
          expect(entry.dispose).toHaveBeenCalledTimes(1);
        }
      }),
      { numRuns: 80 },
    );
  });
});

describe("carriedMeetingFromLeave validation invariants [399bc3631]", () => {
  it("guards playing, playback presence, audio/* mediaType, finite non-negative seconds, and allowlisted rates", () => {
    const mediaTypeArb = fc.oneof(
      fc.constant(undefined),
      fc.constantFrom(
        "audio/mpeg",
        "AUDIO/WAV",
        "Audio/ogg; codecs=opus",
        "video/mp4",
        "application/pdf",
        "text/plain",
        "",
        "audio",
      ),
    );
    const secondsArb = fc.oneof(
      fc.double({ min: -100, max: 3600, noNaN: false }),
      fc.constantFrom(
        0,
        -0.001,
        Number.NaN,
        Number.POSITIVE_INFINITY,
        Number.NEGATIVE_INFINITY,
      ),
    );
    const rateArb = fc.oneof(
      fc.constantFrom<number>(...MEETING_PLAYBACK_RATES),
      fc.double({ min: -2, max: 5, noNaN: false }),
    );

    fc.assert(
      fc.property(
        fc.boolean(),
        fc.boolean(),
        mediaTypeArb,
        secondsArb,
        rateArb,
        (playing, hasPlayback, mediaType, seconds, rate) => {
          const dispose = vi.fn();
          const playback = hasPlayback
            ? { dispose, url: "blob:audio-1" }
            : undefined;
          const result = carriedMeetingFromLeave(
            {
              filename: "rec.mp3",
              href: "/t/t1/library/meetings/m1",
              mediaType,
              meetingId: "m1",
              playback,
              title: "Sync",
            },
            { playing, rate, seconds },
          );

          const shouldAccept =
            playing &&
            hasPlayback &&
            Boolean(mediaType?.toLowerCase().startsWith("audio/")) &&
            Number.isFinite(seconds) &&
            seconds >= 0;

          if (!shouldAccept) {
            expect(result).toBeUndefined();
          } else {
            expect(result).toBeDefined();
            expect(result!.src).toBe("blob:audio-1");
            expect(result!.dispose).toBe(dispose);
            expect(result!.seconds).toBe(seconds);
            expect(MEETING_PLAYBACK_RATES).toContain(result!.rate);
            const expectedRate = (
              MEETING_PLAYBACK_RATES as readonly number[]
            ).includes(rate)
              ? rate
              : DEFAULT_MEETING_PLAYBACK_RATE;
            expect(result!.rate).toBe(expectedRate);
          }
        },
      ),
      { numRuns: 150 },
    );
  });
});
