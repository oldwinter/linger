// @vitest-environment jsdom
import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { VoiceCommandContext } from "../chat/voice-mode/commands/voice-command";
import { createVoiceLiveArbiter } from "../chat/voice-mode/live/voice-live-arbiter";
import {
  readSpeakerNames,
  writeSpeakerNames,
  type SpeakerNameMap,
} from "./speaker-names";
import { wordsStillBeingSaid } from "./words-still-being-said";

// Covers commits:
// - 2e418b1bc (words-still-being-said-repetition-and-prefix-strip)
// - 34cf41fcb (speaker-names-lru-cache-bound, voice-live-arbiter-settle-timer-cleanup)

describe("wordsStillBeingSaid repetition and boundary prefix stripping [2e418b1bc]", () => {
  const tokenArb = fc.stringMatching(/^[a-zA-Z0-9\u4e00-\u4e10.,!?]{1,12}$/);
  const phraseArb = fc
    .array(tokenArb, { minLength: 1, maxLength: 5 })
    .map((tokens) => tokens.join(" "));

  it("handles blank inputs, preserves exact repetitions of last confirmed sentence, and strips only boundary prefixes", () => {
    fc.assert(
      fc.property(
        fc.option(
          fc.oneof(
            fc.constant(""),
            fc.constant("   \t\n  "),
            phraseArb,
            fc.string({ maxLength: 40 }),
          ),
          { nil: undefined },
        ),
        fc.array(phraseArb, { maxLength: 6 }),
        (partial, confirmedTexts) => {
          const confirmed = confirmedTexts.map((text) => ({ text }));
          const result = wordsStillBeingSaid(partial, confirmed);

          const trimmedPartial = partial?.trim();
          if (!trimmedPartial) {
            expect(result).toBeUndefined();
            return;
          }

          if (result !== undefined) {
            expect(result.length).toBeGreaterThan(0);
            expect(result).toBe(result.trim());
          }

          const last = confirmed.at(-1)?.text.trim();
          if (!last || trimmedPartial === last) {
            expect(result).toBe(trimmedPartial);
          }
        },
      ),
      { numRuns: 150 },
    );
  });

  it("preserves exact repetition, strips space/newline confirmed prefix, and never strips non-boundary prefixes", () => {
    fc.assert(
      fc.property(
        phraseArb,
        phraseArb,
        fc.constantFrom(" ", "\n"),
        fc.stringMatching(/^[a-z]{1,6}$/),
        (lastConfirmed, remainder, separator, suffixNoSpace) => {
          const confirmed = [{ text: "earlier line" }, { text: lastConfirmed }];

          // Exact repetition of last confirmed sentence stays visible
          expect(wordsStillBeingSaid(`  ${lastConfirmed}  `, confirmed)).toBe(
            lastConfirmed,
          );

          // Boundary prefix (`${last} ` or `${last}\n`) strips only the confirmed prefix
          expect(
            wordsStillBeingSaid(
              ` ${lastConfirmed}${separator}  ${remainder} `,
              confirmed,
            ),
          ).toBe(remainder);

          // Non-boundary continuation (e.g. `cat` vs `caterpillar`) is never stripped
          const nonBoundary = `${lastConfirmed}${suffixNoSpace}`;
          expect(wordsStillBeingSaid(nonBoundary, confirmed)).toBe(nonBoundary);
        },
      ),
      { numRuns: 100 },
    );
  });
});

describe("speaker-names LRU cache bound and sanitization [34cf41fcb]", () => {
  it("caps in-memory LRU cache at 128 entries, evicts LRU first, sanitizes keys, and preserves cache-hit referential identity", () => {
    const validKeyArb = fc.integer({ min: 1, max: 9 }).map((n) => `spk_${n}`);
    const invalidKeyArb = fc.constantFrom(
      "spk_0",
      "constructor",
      "toString",
      "__proto__",
      "speaker_1",
      "",
    );

    fc.assert(
      fc.property(
        fc.stringMatching(/^[a-z0-9]{2,8}$/),
        fc.array(
          fc.tuple(
            fc.oneof(validKeyArb, invalidKeyArb),
            fc.oneof(
              fc.constant(""),
              fc.constant("   "),
              fc.stringMatching(/^[A-Za-z ]{1,50}$/),
            ),
          ),
          { minLength: 1, maxLength: 6 },
        ),
        (runPrefix, rawEntries) => {
          localStorage.clear();

          // Build a map containing both valid spk_N entries and invalid/prototype-like keys
          const input: SpeakerNameMap = {};
          for (const [k, v] of rawEntries) {
            if (k !== "__proto__") {
              input[k] = v;
            }
          }
          // Guarantee at least one valid entry so parsed map is non-empty (distinct object per parse)
          input.spk_1 = "Alice";

          const firstId = `${runPrefix}-cap-0`;
          writeSpeakerNames(firstId, input);
          const firstRef = readSpeakerNames(firstId);

          // Verify sanitization: only /^spk_[1-9][0-9]*$/ with trimmed 1..40 char names survive
          for (const [k, v] of Object.entries(firstRef)) {
            expect(/^spk_[1-9][0-9]*$/.test(k)).toBe(true);
            expect(v).toBe(v.trim());
            expect(v.length).toBeGreaterThan(0);
            expect(v.length).toBeLessThanOrEqual(40);
          }

          // Cache hit preserves exact object reference identity
          expect(readSpeakerNames(firstId)).toBe(firstRef);

          // Write 128 additional distinct captureIds (> 128 total -> evicts firstId from LRU)
          const secondId = `${runPrefix}-cap-1`;
          for (let i = 1; i <= 128; i += 1) {
            writeSpeakerNames(`${runPrefix}-cap-${i}`, { spk_1: `User ${i}` });
          }

          // secondId is still within the 128-entry LRU window -> cache hit preserves ref
          const secondRef = readSpeakerNames(secondId);
          expect(readSpeakerNames(secondId)).toBe(secondRef);

          // firstId was evicted from the 128-entry LRU cache, so reloading from localStorage
          // returns an equal sanitized object with a new reference
          const reloadedFirst = readSpeakerNames(firstId);
          expect(reloadedFirst).toEqual(firstRef);
          expect(reloadedFirst).not.toBe(firstRef);

          // Corrupted localStorage JSON never throws and safely falls back to empty map
          const badId = `${runPrefix}-corrupt`;
          localStorage.setItem(
            `linger.voice-speaker-names.${badId}`,
            "{broken-json",
          );
          expect(readSpeakerNames(badId)).toEqual({});
        },
      ),
      { numRuns: 20 },
    );
  });
});

describe("createVoiceLiveArbiter settle timer cleanup [34cf41fcb]", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("clears fallback settle timer in finally whenever pending turns finish early, leaving zero active timers", async () => {
    const turnSpecArb = fc.record({
      delayMs: fc.integer({ min: 0, max: 200 }),
      shouldReject: fc.boolean(),
      text: fc.stringMatching(/^[a-zA-Z ]{3,20}$/),
    });

    await fc.assert(
      fc.asyncProperty(
        fc.array(turnSpecArb, { minLength: 1, maxLength: 6 }),
        fc.boolean(),
        async (turnSpecs, includeHungTurn) => {
          vi.useFakeTimers();

          const stubContext = {
            exitVoiceMode: vi.fn(),
          } as unknown as VoiceCommandContext;

          let callIndex = 0;
          const arbiter = createVoiceLiveArbiter({
            active: () => true,
            context: stubContext,
            onTranscript: vi.fn(),
            prepare: () => {
              const spec = turnSpecs[callIndex % turnSpecs.length]!;
              const isHung = includeHungTurn && callIndex === 0;
              callIndex += 1;
              return async () => {
                if (isHung) {
                  // Never resolves before settleMs timeout
                  await new Promise<void>(() => {});
                }
                if (spec.delayMs > 0) {
                  await new Promise<void>((resolve) => {
                    setTimeout(resolve, spec.delayMs);
                  });
                }
                if (spec.shouldReject) {
                  throw new Error("save failed");
                }
              };
            },
            send: vi.fn(),
            voiceSessionId: () => "vs-1",
          });

          for (let i = 0; i < turnSpecs.length; i += 1) {
            const sendTurn = arbiter.prepareTurn(
              `turn-${i}`,
              `phrase-${i} ${turnSpecs[i]!.text}`,
            );
            void sendTurn().catch(() => {});
          }

          const settlePromise = arbiter.settle();
          if (includeHungTurn) {
            // Advance past the 10_000ms settleMs bound so settle resolves cleanly
            await vi.advanceTimersByTimeAsync(10_500);
          } else {
            // Advance just past the quick turns (well below 10_000ms settleMs)
            await vi.advanceTimersByTimeAsync(250);
          }
          await settlePromise;

          // Zero timers left pending after settle() completes!
          expect(vi.getTimerCount()).toBe(0);
          arbiter.dispose();
          expect(vi.getTimerCount()).toBe(0);
          vi.useRealTimers();
        },
      ),
      { numRuns: 30 },
    );
  });
});
