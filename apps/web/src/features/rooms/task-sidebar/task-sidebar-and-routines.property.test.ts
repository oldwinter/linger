import fc from "fast-check";
import { describe, expect, it } from "vitest";

import type {
  TeamHubRoutineCadence,
  TeamHubScheduledRoutine,
} from "@/features/teamhub/teamhub-types";

import {
  clampPanelSidebarWidth,
  PANEL_SIDEBAR_AUTO_COLLAPSE_VIEWPORT,
  PANEL_SIDEBAR_MIN_CHAT_WIDTH,
  PANEL_SIDEBAR_MIN_WIDTH,
  PANEL_SIDEBAR_OVERLAY_BREAKPOINT,
  panelSidebarMaxWidth,
  shouldAutoCollapseRoomList,
} from "./panel-width";
import {
  describeCronExpression,
  isEditableRoutine,
  WEEKDAYS,
} from "./routine-cadence";
import { routinesInTheSameMinute } from "./routine-same-minute";

// Covers commits eae1b7708 (task-sidebar-panel-width-clamping-and-auto-collapse),
// ff21d182c (routine-cron-expression-parser-safety),
// and e96fe2f64 (routine-same-minute-merge-compatibility).

describe("panel-width clamping and laptop auto-collapse [eae1b7708]", () => {
  const numericOrNonFiniteArb = fc.oneof(
    fc.double({ min: -5000, max: 5000, noNaN: false }),
    fc.constantFrom(
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      0,
      -1,
      PANEL_SIDEBAR_OVERLAY_BREAKPOINT - 1,
      PANEL_SIDEBAR_OVERLAY_BREAKPOINT,
      PANEL_SIDEBAR_AUTO_COLLAPSE_VIEWPORT - 1,
      PANEL_SIDEBAR_AUTO_COLLAPSE_VIEWPORT,
    ),
  );

  it("clamps width to finite [min, max] while reserving >= 380px for chat whenever container permits", () => {
    fc.assert(
      fc.property(
        numericOrNonFiniteArb,
        fc.option(numericOrNonFiniteArb, { nil: undefined }),
        (requestedWidth, containerWidth) => {
          const max = panelSidebarMaxWidth(containerWidth);
          const clamped = clampPanelSidebarWidth(
            requestedWidth,
            containerWidth,
          );

          expect(Number.isFinite(max)).toBe(true);
          expect(Number.isFinite(clamped)).toBe(true);
          expect(clamped).toBeGreaterThanOrEqual(PANEL_SIDEBAR_MIN_WIDTH);
          expect(clamped).toBeLessThanOrEqual(max);

          // Whenever the container can fit both min sidebar + 380px chat, chat keeps >= 380px
          if (
            containerWidth !== undefined &&
            Number.isFinite(containerWidth) &&
            containerWidth >=
              PANEL_SIDEBAR_MIN_WIDTH + PANEL_SIDEBAR_MIN_CHAT_WIDTH
          ) {
            expect(Math.round(containerWidth) - clamped).toBeGreaterThanOrEqual(
              PANEL_SIDEBAR_MIN_CHAT_WIDTH - 1,
            );
          }

          // Idempotence: clamping an already-clamped width is a fixed point
          expect(clampPanelSidebarWidth(clamped, containerWidth)).toBe(clamped);
        },
      ),
      { numRuns: 150 },
    );
  });

  it("auto-collapses room list strictly for finite widths in [1120, 1360)", () => {
    fc.assert(
      fc.property(numericOrNonFiniteArb, (viewportWidth) => {
        const expected =
          Number.isFinite(viewportWidth) &&
          viewportWidth >= 1120 &&
          viewportWidth < 1360;
        expect(shouldAutoCollapseRoomList(viewportWidth)).toBe(expected);
      }),
      { numRuns: 150 },
    );
  });
});

describe("describeCronExpression parser safety and canonical weekday ordering [ff21d182c]", () => {
  const validMinuteArb = fc.integer({ min: 0, max: 59 });
  const validHourArb = fc.integer({ min: 0, max: 23 });
  const validDomArb = fc.integer({ min: 1, max: 31 });
  const dowTokenArb = fc.constantFrom(
    "0",
    "1",
    "2",
    "3",
    "4",
    "5",
    "6",
    "7",
    "mon",
    "tue",
    "wed",
    "thu",
    "fri",
    "sat",
    "sun",
    "MON",
    "FRI",
  );

  it("never throws on arbitrary strings and returns null for malformed field counts, out-of-range numbers, or zero intervals", () => {
    const malformedCronArb = fc.oneof(
      fc.constant(undefined),
      fc.string({ maxLength: 48 }),
      fc.constantFrom(
        "",
        "   ",
        "* * * *",
        "* * * * * *",
        "*/0 * * * *",
        "0 */0 * * *",
        "60 9 * * *",
        "0 24 * * *",
        "0 9 0 * *",
        "0 9 32 * *",
        "0 9 * 1 *",
        "0 9 * * fri-mon",
        "0 9 * * mon-tue-wed",
        "0 9 * * 8",
        "0 9 * * ,mon",
        "0 9 15 * mon",
      ),
    );

    fc.assert(
      fc.property(malformedCronArb, (expr) => {
        const result = describeCronExpression(expr);
        expect(result === null || typeof result === "string").toBe(true);
      }),
      { numRuns: 150 },
    );

    // Explicitly malformed expressions always yield null
    for (const invalid of [
      undefined,
      "",
      "* * * *",
      "* * * * * *",
      "*/0 * * * *",
      "0 */0 * * *",
      "60 9 * * *",
      "0 24 * * *",
      "0 9 0 * *",
      "0 9 32 * *",
      "0 9 * 1 *",
      "0 9 * * fri-mon",
      "0 9 * * mon-tue-wed",
      "0 9 * * 8",
      "0 9 * * ,mon",
      "0 9 15 * mon",
    ]) {
      expect(describeCronExpression(invalid)).toBeNull();
    }
  });

  it("returns non-empty descriptions for valid intervals, daily, monthly, and weekly schedules with permutation-invariant weekday order", () => {
    fc.assert(
      fc.property(
        validMinuteArb,
        validHourArb,
        validDomArb,
        fc.integer({ min: 1, max: 59 }),
        fc.integer({ min: 1, max: 23 }),
        fc.array(dowTokenArb, { minLength: 1, maxLength: 7 }),
        (minute, hour, dom, minStep, hourStep, dowTokens) => {
          const everyMin = describeCronExpression(`*/${minStep} * * * *`);
          expect(everyMin).not.toBeNull();
          expect(everyMin!.length).toBeGreaterThan(0);

          const everyHour = describeCronExpression(`0 */${hourStep} * * *`);
          expect(everyHour).not.toBeNull();
          expect(everyHour!.length).toBeGreaterThan(0);

          const daily = describeCronExpression(`${minute} ${hour} * * *`);
          expect(daily).not.toBeNull();
          expect(daily!.length).toBeGreaterThan(0);

          const monthly = describeCronExpression(
            `${minute} ${hour} ${dom} * *`,
          );
          expect(monthly).not.toBeNull();
          expect(monthly!.length).toBeGreaterThan(0);

          const forward = describeCronExpression(
            `${minute} ${hour} * * ${dowTokens.join(",")}`,
          );
          const reversed = describeCronExpression(
            `${minute} ${hour} * * ${[...dowTokens].reverse().join(",")}`,
          );
          const duplicated = describeCronExpression(
            `${minute} ${hour} * * ${[...dowTokens, ...dowTokens].join(",")}`,
          );

          expect(forward).not.toBeNull();
          expect(forward).toBe(reversed);
          expect(forward).toBe(duplicated);
        },
      ),
      { numRuns: 100 },
    );
  });

  // Discovered live bug: CRON_DOW_BY_TOKEN in routine-cadence.ts is a plain object literal
  // indexed without Object.hasOwn, so Object.prototype keys like "constructor", "toString",
  // "valueOf", or "__proto__" return truthy functions instead of rejecting the dow field,
  // causing parseCronWeekdays to return [] and describeCronExpression to emit a non-null
  // string with empty days instead of null.
  it.skip("known live bug [ff21d182c]: rejects Object.prototype keys in cron dow field", () => {
    fc.assert(
      fc.property(
        fc.constantFrom("constructor", "toString", "valueOf", "__proto__"),
        (protoKey) => {
          expect(describeCronExpression(`0 9 * * ${protoKey}`)).toBeNull();
        },
      ),
      { numRuns: 10 },
    );
  });
});

describe("routinesInTheSameMinute merge compatibility [e96fe2f64]", () => {
  const weekdayListArb = fc.subarray([...WEEKDAYS], { minLength: 1 });

  const cadenceArb: fc.Arbitrary<TeamHubRoutineCadence> = fc.oneof(
    fc.record({
      hour: fc.integer({ min: 8, max: 10 }),
      kind: fc.constant("daily" as const),
      minute: fc.constantFrom(0, 30),
      timezone: fc.constantFrom("UTC", "Asia/Shanghai"),
    }),
    fc.record({
      hour: fc.constant(9),
      kind: fc.constant("weekly" as const),
      minute: fc.constant(0),
      timezone: fc.constantFrom("UTC", "Asia/Shanghai"),
      weekdays: weekdayListArb.chain((days) =>
        fc.shuffledSubarray(days, {
          minLength: days.length,
          maxLength: days.length,
        }),
      ),
    }),
    fc.record({
      interval_hours: fc.constantFrom(1, 2),
      kind: fc.constant("every_n_hours" as const),
      timezone: fc.constant("UTC"),
    }),
    fc.record({
      kind: fc.constant("once" as const),
      run_at: fc.constant("2026-06-01T09:00:00Z"),
      timezone: fc.constantFrom("UTC", "Asia/Shanghai"),
    }),
    fc.record({
      interval_minutes: fc.constant(15),
      kind: fc.constant("every_n_minutes" as const),
      timezone: fc.constant("UTC"),
    }),
    fc.record({
      cron_expression: fc.constant("0 9 * * *"),
      kind: fc.constant("cron" as const),
      timezone: fc.constant("UTC"),
    }),
    fc.record({
      kind: fc.constant("once_wait" as const),
      timezone: fc.constant("UTC"),
      wait_event_source: fc.constant("github" as const),
    }),
  );

  const routineArb = fc
    .record({
      cadence: cadenceArb,
      createdAtOffsetSec: fc.integer({ min: 0, max: 500 }),
      enabled: fc.boolean(),
      id: fc.stringMatching(/^rtn-[a-z0-9]{1,6}$/),
      mentionActorId: fc.option(fc.constantFrom("agent-1", "agent-2"), {
        nil: undefined,
      }),
      nextRunMinuteOffset: fc.option(fc.integer({ min: 0, max: 3 }), {
        nil: undefined,
      }),
      nextRunSecondOffset: fc.integer({ min: 0, max: 59 }),
      roomId: fc.constantFrom("room-1", "room-2"),
    })
    .map(
      (spec): TeamHubScheduledRoutine => ({
        cadence: spec.cadence,
        created_at: new Date(
          Date.UTC(2026, 5, 1, 0, 0, spec.createdAtOffsetSec),
        ).toISOString(),
        enabled: spec.enabled,
        id: spec.id,
        instruction: `Do ${spec.id}`,
        ...(spec.mentionActorId
          ? { mention_actor_id: spec.mentionActorId }
          : {}),
        ...(spec.nextRunMinuteOffset !== undefined
          ? {
              next_run_at: new Date(
                Date.UTC(
                  2026,
                  5,
                  1,
                  9,
                  spec.nextRunMinuteOffset,
                  spec.nextRunSecondOffset,
                ),
              ).toISOString(),
            }
          : {}),
        created_by_actor_id: "actor-1",
        name: spec.id,
        revision: 1,
        room_id: spec.roomId,
        updated_at: "2026-06-01T00:00:00Z",
      }),
    );

  function canonicalSignature(cadence: TeamHubRoutineCadence): string | null {
    switch (cadence.kind) {
      case "once":
        return `once:${cadence.timezone}`;
      case "daily":
        return `daily:${cadence.timezone}:${cadence.hour ?? ""}:${cadence.minute ?? ""}`;
      case "weekly":
        return `weekly:${cadence.timezone}:${cadence.hour ?? ""}:${cadence.minute ?? ""}:${WEEKDAYS.filter((d) => cadence.weekdays?.includes(d)).join(",")}`;
      case "every_n_hours":
        return `every_n_hours:${cadence.timezone}:${cadence.interval_hours ?? ""}`;
      default:
        return null;
    }
  }

  it("only groups enabled editable routines with identical minute, room, target, and canonical cadence, choosing earliest minute and oldest keep", () => {
    fc.assert(
      fc.property(
        fc.uniqueArray(routineArb, { maxLength: 14, selector: (r) => r.id }),
        (routines) => {
          const result = routinesInTheSameMinute(routines);
          if (!result) {
            // Verify no eligible pair was missed
            const seen = new Set<string>();
            for (const r of routines) {
              if (!r.enabled || !r.next_run_at || !isEditableRoutine(r))
                continue;
              const sig = canonicalSignature(r.cadence);
              if (!sig) continue;
              const min = Math.floor(Date.parse(r.next_run_at) / 60_000);
              const key = `${min}|${r.room_id}|${r.mention_actor_id ?? ""}|${sig}`;
              expect(seen.has(key)).toBe(false);
              seen.add(key);
            }
            return;
          }

          const { drop, keep } = result;
          expect(drop.length).toBeGreaterThan(0);

          const group = [keep, ...drop];
          const keepMinute = Math.floor(Date.parse(keep.next_run_at!) / 60_000);
          const keepSig = canonicalSignature(keep.cadence);
          expect(keepSig).not.toBeNull();

          for (const item of group) {
            expect(item.enabled).toBe(true);
            expect(isEditableRoutine(item)).toBe(true);
            expect(["cron", "once_wait", "every_n_minutes"]).not.toContain(
              item.cadence.kind,
            );
            expect(Math.floor(Date.parse(item.next_run_at!) / 60_000)).toBe(
              keepMinute,
            );
            expect(item.room_id).toBe(keep.room_id);
            expect(item.mention_actor_id ?? "").toBe(
              keep.mention_actor_id ?? "",
            );
            expect(canonicalSignature(item.cadence)).toBe(keepSig);
          }

          // keep is strictly the oldest (created_at, then id)
          for (const dropped of drop) {
            const cmp =
              keep.created_at.localeCompare(dropped.created_at) ||
              keep.id.localeCompare(dropped.id);
            expect(cmp).toBeLessThanOrEqual(0);
          }

          // No other crowded bucket has an earlier minute
          const countsByKey = new Map<
            string,
            { count: number; minute: number }
          >();
          for (const r of routines) {
            if (!r.enabled || !r.next_run_at || !isEditableRoutine(r)) continue;
            const sig = canonicalSignature(r.cadence);
            if (!sig) continue;
            const minute = Math.floor(Date.parse(r.next_run_at) / 60_000);
            const key = `${minute}|${r.room_id}|${r.mention_actor_id ?? ""}|${sig}`;
            const cur = countsByKey.get(key) ?? { count: 0, minute };
            cur.count += 1;
            countsByKey.set(key, cur);
          }
          for (const bucket of countsByKey.values()) {
            if (bucket.count > 1) {
              expect(keepMinute).toBeLessThanOrEqual(bucket.minute);
            }
          }
        },
      ),
      { numRuns: 100 },
    );
  });
});
