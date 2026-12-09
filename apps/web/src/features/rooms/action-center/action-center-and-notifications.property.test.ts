import fc from "fast-check";
import { describe, expect, it } from "vitest";

import type {
  TeamHubNeedsYouDecisionItem,
  TeamHubNeedsYouHerdrTerminalItem,
  TeamHubNeedsYouInbox,
  TeamHubRoomListItem,
} from "@/features/teamhub/teamhub-types";

import {
  needsYouInboxCount,
  needsYouNoticeKeys,
  needsYouNotices,
} from "../room-mention-notifications";
import type { TenantRunningTask } from "../use-room-activity";
import { computeActionCenterSummary } from "./action-center-summary";
import { normalizeNeedsYouInbox } from "./normalize-needs-you-inbox";

// Covers commits eae1b7708 (needs-you-notifications-baseline-dedup-and-truncation),
// a592335e3 (needs-you-inbox-boundary-normalization, action-center-summary-malformed-inbox),
// and aab643862 (needs-you-notification-malformed-payload-dedup).

const unknownJsonLikeArb: fc.Arbitrary<unknown> = fc.oneof(
  fc.constant(null),
  fc.constant(undefined),
  fc.boolean(),
  fc.double({ noNaN: false }),
  fc.constantFrom(
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    -5,
    0,
  ),
  fc.string({ maxLength: 32 }),
  fc.array(
    fc.oneof(
      fc.constant(null),
      fc.integer(),
      fc.string(),
      fc.dictionary(fc.string(), fc.string()),
    ),
    {
      maxLength: 5,
    },
  ),
  fc.record({
    counts: fc.oneof(
      fc.constant(null),
      fc.constant(undefined),
      fc.string(),
      fc.record({
        needs_you: fc.oneof(
          fc.integer({ min: -10, max: 50 }),
          fc.constantFrom(
            Number.NaN,
            Number.POSITIVE_INFINITY,
            "5",
            null,
            undefined,
          ),
        ),
        snoozed: fc.oneof(
          fc.integer({ min: -10, max: 50 }),
          fc.constantFrom(Number.NaN, Number.NEGATIVE_INFINITY, null),
        ),
        waiting: fc.oneof(
          fc.integer({ min: -10, max: 50 }),
          fc.constantFrom(Number.NaN, "bad", undefined),
        ),
      }),
    ),
    decisions: fc.oneof(
      fc.constant(null),
      fc.constant("not-an-array"),
      fc.integer(),
      fc.array(
        fc.oneof(
          fc.constant(null),
          fc.string(),
          fc.constant([]),
          fc.record({
            card: fc.oneof(
              fc.constant(null),
              fc.constant(undefined),
              fc.record({
                status: fc.constantFrom(
                  "pending",
                  "approved",
                  "denied",
                  "expired",
                ),
                title: fc.string({ maxLength: 240 }),
              }),
            ),
            decision_id: fc.oneof(
              fc.string({ maxLength: 16 }),
              fc.constant(null),
            ),
            room_id: fc.constantFrom("room-1", "room-2", ""),
            snoozed: fc.boolean(),
          }),
        ),
        { maxLength: 6 },
      ),
    ),
    generated_at: fc.oneof(
      fc.constant("2026-06-01T00:00:00Z"),
      fc.constant(""),
      fc.constant(null),
      fc.integer(),
    ),
    herdr_terminals: fc.oneof(
      fc.constant(null),
      fc.constant({ bad: true }),
      fc.array(
        fc.oneof(
          fc.constant(null),
          fc.integer(),
          fc.record({
            address: fc.string({ maxLength: 24 }),
            block_reason: fc.oneof(
              fc.string({ maxLength: 220 }),
              fc.constant(undefined),
            ),
            id: fc.oneof(fc.string({ maxLength: 16 }), fc.constant(null)),
            name: fc.string({ maxLength: 24 }),
            room_id: fc.constantFrom("room-1", "room-2"),
            snoozed: fc.boolean(),
          }),
        ),
        { maxLength: 6 },
      ),
    ),
    waiting_work_items: fc.oneof(
      fc.constant(null),
      fc.constant("broken"),
      fc.array(
        fc.oneof(
          fc.constant(null),
          fc.record({ snoozed: fc.boolean() }), // missing work_item!
          fc.record({
            snoozed: fc.boolean(),
            work_item: fc.oneof(
              fc.constant(null),
              fc.constant("not-obj"),
              fc.record({
                id: fc.string({ maxLength: 12 }),
                title: fc.string({ maxLength: 20 }),
              }),
            ),
          }),
        ),
        { maxLength: 6 },
      ),
    ),
  }),
);

describe("normalizeNeedsYouInbox boundary invariants [a592335e3]", () => {
  it("never throws on arbitrary unknown payloads, guarantees valid normalized shape, is idempotent, and matches needsYouInboxCount", () => {
    fc.assert(
      fc.property(unknownJsonLikeArb, (raw) => {
        const normalized = normalizeNeedsYouInbox(raw);

        expect(Number.isFinite(normalized.counts.needs_you)).toBe(true);
        expect(normalized.counts.needs_you).toBeGreaterThanOrEqual(0);
        expect(Number.isFinite(normalized.counts.snoozed)).toBe(true);
        expect(normalized.counts.snoozed).toBeGreaterThanOrEqual(0);
        expect(Number.isFinite(normalized.counts.waiting)).toBe(true);
        expect(normalized.counts.waiting).toBeGreaterThanOrEqual(0);
        expect(typeof normalized.generated_at).toBe("string");

        expect(Array.isArray(normalized.decisions)).toBe(true);
        expect(Array.isArray(normalized.herdr_terminals)).toBe(true);
        expect(Array.isArray(normalized.waiting_work_items)).toBe(true);

        for (const decision of normalized.decisions) {
          expect(typeof decision).toBe("object");
          expect(decision).not.toBeNull();
          expect(Array.isArray(decision)).toBe(false);
        }
        for (const terminal of normalized.herdr_terminals) {
          expect(typeof terminal).toBe("object");
          expect(terminal).not.toBeNull();
          expect(Array.isArray(terminal)).toBe(false);
        }
        for (const entry of normalized.waiting_work_items) {
          expect(typeof entry).toBe("object");
          expect(entry).not.toBeNull();
          expect(typeof entry.work_item).toBe("object");
          expect(entry.work_item).not.toBeNull();
        }

        // Idempotence
        expect(normalizeNeedsYouInbox(normalized)).toEqual(normalized);

        // Consistency with needsYouInboxCount
        expect(needsYouInboxCount(raw)).toBe(normalized.counts.needs_you);
      }),
      { numRuns: 100 },
    );
  });
});

describe("computeActionCenterSummary malformed inbox invariants [a592335e3]", () => {
  const roomArb: fc.Arbitrary<TeamHubRoomListItem> = fc.record({
    archived_at: fc.option(fc.constant("2026-05-01T00:00:00Z"), {
      nil: undefined,
    }),
    created_at: fc.constant("2026-05-01T00:00:00Z"),
    created_by: fc.constant({
      display_name: "Owner",
      id: "owner-1",
      kind: "human" as const,
      tenant_id: "tenant-1",
    }),
    id: fc.constantFrom("room-1", "room-2", "thread-1", "thread-2"),
    kind: fc.constantFrom(
      "room" as const,
      "direct" as const,
      "thread" as const,
    ),
    latest_room_seq: fc.constant(0),
    name: fc.constantFrom("General", "Ops", "Thread A"),
    parent_room_id: fc.option(fc.constantFrom("room-1", "room-2"), {
      nil: undefined,
    }),
    read_through_room_seq: fc.constant(0),
    tenant_id: fc.constant("tenant-1"),
    unread_mention_count: fc.integer({ min: 0, max: 5 }),
    unread_message_count: fc.integer({ min: 0, max: 10 }),
    updated_at: fc.constant("2026-06-01T00:00:00Z"),
  });

  const runningTaskArb: fc.Arbitrary<TenantRunningTask> = fc.record({
    assignee_agent_id: fc.constant("agent-1"),
    assignee_room_id: fc.option(fc.constantFrom("room-1", "room-2"), {
      nil: undefined,
    }),
    origin_room_id: fc.constantFrom("room-1", "room-2"),
    started_at: fc.constant("2026-06-01T00:00:00Z"),
    status: fc.constant("running" as const),
    task_id: fc.stringMatching(/^task-[0-9]{1,3}$/),
    title: fc.constant("Background run"),
    work_item_id: fc.constant("wi-1"),
  });

  it("never throws on malformed inbox inputs and cleanly partitions active vs snoozed subsets", () => {
    fc.assert(
      fc.property(
        unknownJsonLikeArb,
        fc.array(roomArb, { maxLength: 6 }),
        fc.array(fc.constantFrom("room-1", "room-2", "thread-1"), {
          maxLength: 3,
        }),
        fc.array(fc.constantFrom("room-1", "room-2", "thread-2"), {
          maxLength: 3,
        }),
        fc.array(runningTaskArb, { maxLength: 4 }),
        (rawInbox, rooms, runningRoomIds, failedRoomIds, runningTasks) => {
          const summary = computeActionCenterSummary({
            failedRoomIds,
            inbox: rawInbox as TeamHubNeedsYouInbox,
            rooms,
            runningRoomIds,
            runningTasks,
          });
          const normalized = normalizeNeedsYouInbox(rawInbox);

          // Exact partition of normalized decisions/terminals/waiting items into active vs snoozed
          expect(
            summary.activeDecisions.length + summary.snoozedDecisions.length,
          ).toBe(normalized.decisions.length);
          expect(
            summary.activeTerminals.length + summary.snoozedTerminals.length,
          ).toBe(normalized.herdr_terminals.length);
          expect(
            summary.activeWaitingItems.length +
              summary.snoozedWaitingItems.length,
          ).toBe(normalized.waiting_work_items.length);

          for (const d of summary.activeDecisions)
            expect(Boolean(d.snoozed)).toBe(false);
          for (const d of summary.snoozedDecisions)
            expect(Boolean(d.snoozed)).toBe(true);
          for (const t of summary.activeTerminals)
            expect(Boolean(t.snoozed)).toBe(false);
          for (const t of summary.snoozedTerminals)
            expect(Boolean(t.snoozed)).toBe(true);
          for (const w of summary.activeWaitingItems)
            expect(Boolean(w.snoozed)).toBe(false);
          for (const w of summary.snoozedWaitingItems)
            expect(Boolean(w.snoozed)).toBe(true);

          // Non-negative consistent summary counts
          expect(summary.needsYouCount).toBe(
            summary.activeDecisions.length +
              summary.activeTerminals.length +
              summary.attentionItemCount,
          );
          expect(summary.waitingCount).toBe(summary.activeWaitingItems.length);
          expect(summary.runningCount).toBe(
            runningTasks.length + summary.activeRunCount,
          );
          expect(summary.snoozedCount).toBe(
            summary.snoozedDecisions.length +
              summary.snoozedTerminals.length +
              summary.snoozedWaitingItems.length,
          );
          expect(summary.needsYouCount).toBeGreaterThanOrEqual(0);
          expect(summary.waitingCount).toBeGreaterThanOrEqual(0);
          expect(summary.runningCount).toBeGreaterThanOrEqual(0);
          expect(summary.snoozedCount).toBeGreaterThanOrEqual(0);
        },
      ),
      { numRuns: 100 },
    );
  });
});

describe("needsYouNoticeKeys & needsYouNotices baseline, dedup, truncation, and malformed guards [eae1b7708, aab643862]", () => {
  const uniqueInboxArb = fc
    .record({
      decisions: fc.uniqueArray(
        fc.record({
          decisionId: fc.stringMatching(/^d-[0-9]{1,3}$/),
          snoozed: fc.boolean(),
          status: fc.constantFrom(
            "pending" as const,
            "approved" as const,
            "denied" as const,
            "expired" as const,
          ),
          title: fc.oneof(
            fc.constant(""),
            fc.constant("   "),
            fc.stringMatching(/^[a-zA-Z0-9 ]{1,240}$/),
          ),
        }),
        { maxLength: 8, selector: (item) => item.decisionId },
      ),
      terminals: fc.uniqueArray(
        fc.record({
          blockReason: fc.oneof(
            fc.constant(""),
            fc.stringMatching(/^[a-zA-Z0-9 ]{1,240}$/),
          ),
          id: fc.stringMatching(/^term-[0-9]{1,3}$/),
          snoozed: fc.boolean(),
        }),
        { maxLength: 8, selector: (item) => item.id },
      ),
    })
    .map(
      ({ decisions, terminals }): TeamHubNeedsYouInbox => ({
        counts: {
          needs_you: decisions.length + terminals.length,
          snoozed: 0,
          waiting: 0,
        },
        decisions: decisions.map(
          (d): TeamHubNeedsYouDecisionItem => ({
            card: {
              card_type: "personal_notice",
              decision_id: d.decisionId,
              decision_owner: {
                display_name: "Owner",
                id: "owner-1",
                kind: "human",
              },
              intent: "decision_requested",
              kind: "room_creation",
              requester: {
                display_name: "Bot",
                id: "bot-1",
                kind: "agent",
              },
              status: d.status,
              title: d.title,
              version: 1,
            },
            created_at: "2026-06-01T00:00:00Z",
            decision_id: d.decisionId,
            message_id: `msg-${d.decisionId}`,
            room_id: "room-1",
            room_kind: "room",
            room_member_decision_allowed: true,
            room_name: "Room 1",
            snoozed: d.snoozed,
          }),
        ),
        generated_at: "2026-06-01T00:00:00Z",
        herdr_terminals: terminals.map(
          (term): TeamHubNeedsYouHerdrTerminalItem => ({
            address: "local:1",
            block_reason: term.blockReason,
            computer_id: "comp-1",
            computer_name: "Mac",
            computer_online: true,
            id: term.id,
            name: `Term ${term.id}`,
            room_id: "room-1",
            room_name: "Room 1",
            snoozed: term.snoozed,
            status_ms: 0,
            turn: 1,
            updated_at: "2026-06-01T00:00:00Z",
          }),
        ),
        waiting_work_items: [],
      }),
    );

  it("suppresses baseline (seen=undefined), excludes snoozed/non-pending/seen items, avoids duplicates, and truncates bodies <= 161 chars", () => {
    fc.assert(
      fc.property(
        uniqueInboxArb,
        fc.array(
          fc.oneof(
            fc.stringMatching(/^decision:d-[0-9]{1,3}$/),
            fc.stringMatching(/^terminal:term-[0-9]{1,3}$/),
          ),
          { maxLength: 6 },
        ),
        (inbox, seenList) => {
          // Baseline suppression
          expect(needsYouNotices(inbox, undefined)).toEqual([]);

          const keys = needsYouNoticeKeys(inbox);
          // Re-running against current keys always emits nothing
          expect(needsYouNotices(inbox, keys)).toEqual([]);

          const seen = new Set(seenList);
          const notices = needsYouNotices(inbox, seen);
          const emittedKeys = new Set<string>();

          for (const notice of notices) {
            expect(keys.has(notice.key)).toBe(true);
            expect(seen.has(notice.key)).toBe(false);
            expect(emittedKeys.has(notice.key)).toBe(false);
            emittedKeys.add(notice.key);
            expect(notice.body.length).toBeGreaterThan(0);
            expect(notice.body.length).toBeLessThanOrEqual(161);
          }

          // No snoozed or non-pending decision can appear in keys or notices
          for (const d of inbox.decisions) {
            const key = `decision:${d.decision_id}`;
            if (d.snoozed || d.card.status !== "pending") {
              expect(keys.has(key)).toBe(false);
              expect(emittedKeys.has(key)).toBe(false);
            }
          }
          for (const t of inbox.herdr_terminals) {
            const key = `terminal:${t.id}`;
            if (t.snoozed) {
              expect(keys.has(key)).toBe(false);
              expect(emittedKeys.has(key)).toBe(false);
            }
          }
        },
      ),
      { numRuns: 100 },
    );
  });

  it("never throws on arbitrary malformed payloads across needsYouInboxCount, needsYouNoticeKeys, and needsYouNotices", () => {
    fc.assert(
      fc.property(
        unknownJsonLikeArb,
        fc.option(fc.array(fc.string({ maxLength: 20 }), { maxLength: 6 }), {
          nil: undefined,
        }),
        (rawInbox, seenArr) => {
          const inbox = rawInbox as TeamHubNeedsYouInbox | null | undefined;
          const count = needsYouInboxCount(inbox);
          expect(Number.isFinite(count)).toBe(true);
          expect(count).toBeGreaterThanOrEqual(0);

          const keys = needsYouNoticeKeys(inbox);
          expect(needsYouNotices(inbox, keys)).toEqual([]);

          const seen = seenArr === undefined ? undefined : new Set(seenArr);
          const notices = needsYouNotices(inbox, seen);
          if (seen === undefined) {
            expect(notices).toEqual([]);
          }
          const emittedKeys = new Set<string>();
          for (const notice of notices) {
            expect(keys.has(notice.key)).toBe(true);
            expect(seen?.has(notice.key)).toBe(false);
            expect(emittedKeys.has(notice.key)).toBe(false);
            emittedKeys.add(notice.key);
            expect(notice.body.length).toBeGreaterThan(0);
            expect(notice.body.length).toBeLessThanOrEqual(161);
          }
        },
      ),
      { numRuns: 100 },
    );
  });

  it("needsYouNotices deduplicates duplicate decision and terminal IDs within the same inbox batch", () => {
    const dupDecision: TeamHubNeedsYouDecisionItem = {
      card: {
        card_type: "personal_notice",
        decision_id: "d-1",
        decision_owner: {
          display_name: "Owner",
          id: "o-1",
          kind: "human",
        },
        intent: "decision_requested",
        kind: "room_creation",
        requester: {
          display_name: "Bot",
          id: "b-1",
          kind: "agent",
        },
        status: "pending",
        title: "Create room",
        version: 1,
      },
      created_at: "2026-06-01T00:00:00Z",
      decision_id: "d-1",
      message_id: "m-1",
      room_id: "r-1",
      room_kind: "room",
      room_member_decision_allowed: true,
      room_name: "Room 1",
      snoozed: false,
    };
    const dupTerminal: TeamHubNeedsYouHerdrTerminalItem = {
      address: "local:1",
      block_reason: "Needs approval",
      computer_id: "comp-1",
      computer_name: "Mac",
      computer_online: true,
      id: "term-1",
      name: "Terminal 1",
      room_id: "r-1",
      room_name: "Room 1",
      snoozed: false,
      status_ms: 0,
      turn: 1,
      updated_at: "2026-06-01T00:00:00Z",
    };
    const inbox: TeamHubNeedsYouInbox = {
      counts: { needs_you: 4, snoozed: 0, waiting: 0 },
      decisions: [dupDecision, dupDecision],
      generated_at: "2026-06-01T00:00:00Z",
      herdr_terminals: [dupTerminal, dupTerminal],
      waiting_work_items: [],
    };
    const notices = needsYouNotices(inbox, new Set());
    expect(notices.map((n) => n.key)).toEqual([
      "decision:d-1",
      "terminal:term-1",
    ]);
    expect(new Set(notices.map((n) => n.key)).size).toBe(notices.length);
  });
});
