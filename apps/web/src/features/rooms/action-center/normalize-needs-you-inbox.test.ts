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
      decisions: [
        null,
        { card: null, decision_id: "dec-null-card", snoozed: false },
        {
          card: {
            requester: null,
            status: "pending",
            title: "Approve release",
          },
          decision_id: "dec-1",
          snoozed: false,
        },
      ],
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
        {
          pending_decision_ids: null,
          snoozed: false,
          work_item: { assignees: null, id: "wi-1" },
        },
      ],
    });
    expect(normalized.counts).toEqual({ needs_you: 2, snoozed: 1, waiting: 1 });
    expect(normalized.decisions).toHaveLength(2);
    expect(normalized.decisions[0]!.decision_id).toBe("dec-null-card");
    expect(normalized.decisions[0]!.card).toBeUndefined();
    expect(normalized.decisions[1]!.decision_id).toBe("dec-1");
    expect(normalized.decisions[1]!.card.requester).toEqual({
      display_name: "",
      id: "",
      kind: "human",
    });
    expect(normalized.due_tracking_items).toHaveLength(1);
    expect(normalized.herdr_terminals).toHaveLength(1);
    expect(normalized.waiting_work_items).toHaveLength(1);
    expect(normalized.waiting_work_items[0]!.pending_decision_ids).toEqual([]);
    expect(normalized.waiting_work_items[0]!.work_item.assignees).toEqual([]);
    expect(normalized.generated_at).toBe("2026-12-06T12:00:00Z");
    expect(normalizeNeedsYouInbox(normalized)).toEqual(normalized);
  });

  it("normalizes Go JSON null slices and nested null fields in decisions, waiting items, and due tracking items", () => {
    const normalized = normalizeNeedsYouInbox({
      counts: { needs_you: 1, snoozed: 0, waiting: 1 },
      decisions: [
        {
          card: {
            requester: { display_name: null, id: null, kind: "agent" },
            status: null,
            title: null,
          },
          decision_id: "dec-null-fields",
          room_id: null,
          room_name: null,
          snoozed: null,
        },
      ],
      due_tracking_items: [
        {
          content: null,
          id: "ti-1",
          snoozed: null,
          source_ref: null,
        },
      ],
      generated_at: "2026-12-12T12:00:00Z",
      herdr_terminals: [],
      waiting_work_items: [
        {
          needs_approval: null,
          pending_decision_ids: [null, "", "dec-valid", 42],
          snoozed: null,
          work_item: { assignees: null, id: "wi-go-null" },
        },
      ],
    });

    expect(normalized.decisions[0]!.card).toMatchObject({
      requester: { display_name: "", id: "", kind: "agent" },
      status: "",
      title: "",
    });
    expect(normalized.decisions[0]!.room_id).toBe("");
    expect(normalized.decisions[0]!.room_name).toBe("");
    expect(normalized.decisions[0]!.snoozed).toBe(false);
    expect(normalized.waiting_work_items[0]!.pending_decision_ids).toEqual([
      "dec-valid",
    ]);
    expect(normalized.waiting_work_items[0]!.needs_approval).toBe(false);
    expect(normalized.due_tracking_items![0]).toMatchObject({
      content: "",
      id: "ti-1",
      snoozed: false,
      source_ref: "",
    });
    expect(normalizeNeedsYouInbox(normalized)).toEqual(normalized);
  });

  it("preserves positive integer revision on due_tracking_items and strips invalid values", () => {
    const normalized = normalizeNeedsYouInbox({
      counts: { needs_you: 4, snoozed: 0, waiting: 0 },
      decisions: [],
      due_tracking_items: [
        { content: "Valid rev", id: "ti-valid", revision: 7, snoozed: false },
        { content: "Zero rev", id: "ti-zero", revision: 0, snoozed: false },
        { content: "Float rev", id: "ti-float", revision: 2.5, snoozed: false },
        {
          content: "String rev",
          id: "ti-str",
          revision: "3",
          snoozed: false,
        },
        { content: "Legacy omitted", id: "ti-legacy", snoozed: false },
      ],
      generated_at: "2026-12-22T12:00:00Z",
      herdr_terminals: [],
      waiting_work_items: [],
    });

    expect(normalized.due_tracking_items![0]!.revision).toBe(7);
    expect(normalized.due_tracking_items![1]!.revision).toBeUndefined();
    expect(normalized.due_tracking_items![2]!.revision).toBeUndefined();
    expect(normalized.due_tracking_items![3]!.revision).toBeUndefined();
    expect(normalized.due_tracking_items![4]!.revision).toBeUndefined();
  });
});
