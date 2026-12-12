import { describe, expect, it } from "vitest";

import {
  EMPTY_NEEDS_YOU_INBOX,
  needsYouInboxCount,
  normalizeNeedsYouInbox,
} from "./normalize-needs-you-inbox";

describe("normalizeNeedsYouInbox", () => {
  it("returns EMPTY_NEEDS_YOU_INBOX for null, undefined, and non-object payloads", () => {
    expect(normalizeNeedsYouInbox(undefined)).toEqual(EMPTY_NEEDS_YOU_INBOX);
    expect(normalizeNeedsYouInbox(null)).toEqual(EMPTY_NEEDS_YOU_INBOX);
    expect(normalizeNeedsYouInbox("malformed")).toEqual(EMPTY_NEEDS_YOU_INBOX);
    expect(normalizeNeedsYouInbox([])).toEqual(EMPTY_NEEDS_YOU_INBOX);
  });

  it("normalizes missing or null counts and non-array lists without throwing", () => {
    const missingCounts = normalizeNeedsYouInbox({
      decisions: [],
      herdr_terminals: [],
      waiting_work_items: [],
    });
    expect(missingCounts.counts).toEqual({
      needs_you: 0,
      snoozed: 0,
      waiting: 0,
    });
    expect(needsYouInboxCount(missingCounts)).toBe(0);

    const malformed = normalizeNeedsYouInbox({
      counts: null,
      decisions: null,
      generated_at: 42,
      herdr_terminals: "invalid",
      waiting_work_items: { bad: true },
    });
    expect(malformed).toEqual(EMPTY_NEEDS_YOU_INBOX);
    expect(needsYouInboxCount({ counts: { needs_you: Number.NaN } })).toBe(0);
    expect(needsYouInboxCount({ counts: { needs_you: -3 } })).toBe(0);
    expect(needsYouInboxCount({ counts: { needs_you: 4 } })).toBe(4);
  });

  it("drops null or malformed entries inside array fields while keeping valid objects", () => {
    const normalized = normalizeNeedsYouInbox({
      counts: { needs_you: 2, snoozed: 1, waiting: 1 },
      decisions: [null, { decision_id: "dec-1", snoozed: false }],
      due_tracking_items: [
        null,
        { content: "Missing id" },
        {
          content: "Sign vendor agreement",
          created_at: "2026-12-06T09:00:00Z",
          due_at: "2026-12-06T11:00:00Z",
          id: "ti_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
          kind: "todo",
          overdue: true,
          snoozed: false,
          source_ref: "room:1",
          updated_at: "2026-12-06T09:00:00Z",
        },
      ],
      generated_at: "2026-12-06T12:00:00Z",
      herdr_terminals: [undefined, { id: "term-1", snoozed: false }],
      waiting_work_items: [
        null,
        { snoozed: false },
        { snoozed: false, work_item: { id: "wi-1" } },
      ],
    });
    expect(normalized.counts).toEqual({ needs_you: 2, snoozed: 1, waiting: 1 });
    expect(normalized.decisions).toHaveLength(1);
    expect(normalized.due_tracking_items).toHaveLength(1);
    expect(normalized.herdr_terminals).toHaveLength(1);
    expect(normalized.waiting_work_items).toHaveLength(1);
    expect(normalized.generated_at).toBe("2026-12-06T12:00:00Z");
  });
});
