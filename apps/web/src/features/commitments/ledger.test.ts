// @vitest-environment jsdom
import { clearAccountPreferenceKeys } from "@/lib/local-preference-keys";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearCommitmentLedgers,
  collect,
  draft,
  hasCommitmentLedgers,
  isFollowUp,
  ledgerKey,
  mergeMention,
  readLedger,
  reconcileLedger,
  saveLedger,
  sourcePath,
  subscribeCommitmentLedgers,
  type Excerpt,
  type Suggestion,
} from "./ledger";

function chat(
  roomId: string,
  actorId = "me",
  at = "2026-12-19T12:00:00Z",
): Excerpt {
  return {
    location: { kind: "chat", roomId, actorId, messageId: "msg-" + roomId },
    label: roomId,
    speaker: "Alex",
    text: "I will send notes.",
    at,
  };
}
const prediction: Suggestion = {
  index: 0,
  quote: "I will send notes.",
  action: "send notes",
  due: "2026-12-20",
  ambiguous: false,
  owner: "",
};
const meeting: Excerpt = {
  ...chat("other"),
  location: {
    kind: "meeting",
    entryId: "entry",
    versionId: "version",
    seconds: 62,
    turn: 2,
  },
};

describe("commitment ledger", () => {
  beforeEach(() => localStorage.clear());
  it("merges repeated promises across chats without conflating actors, dates or ambiguous dates", () => {
    const a = draft(chat("a"), "me", prediction);
    const rows = collect(
      [a],
      [
        draft(chat("a"), "me", prediction),
        draft(chat("b"), "me", prediction),
        draft(chat("c", "peer"), "me", prediction),
        draft(chat("d"), "me", { ...prediction, due: "2026-12-21" }),
        draft(chat("e"), "me", { ...prediction, ambiguous: true }),
      ],
    );
    expect(rows).toHaveLength(4);
    expect(
      rows
        .find((r) => r.id === a.id)
        ?.mentions.map((m) => sourcePath("tenant", m)),
    ).toEqual([
      "/t/tenant/rooms/a/chat?message=msg-a",
      "/t/tenant/rooms/b/chat?message=msg-b",
    ]);
    expect(rows[0]?.due).toBe("");
    expect(rows[2]?.lane).toBe("waiting");
  });
  it("preserves hand corrections and archived decisions on rescan, including manually merged meeting evidence", () => {
    const row = {
      ...draft(chat("a"), "me", prediction),
      status: "active" as const,
      action: "Corrected",
      taskId: "work",
    };
    const from = draft(meeting, "me");
    const merged = mergeMention([row, from], from.id, row.id);
    expect(merged).toHaveLength(1);
    expect(merged[0]?.mentions).toHaveLength(2);
    expect(sourcePath("tenant", meeting)).toBe(
      "/t/tenant/library/meetings?entry=entry&file=summary&at=62",
    );
    for (const status of ["done", "ignored"] as const) {
      const archived = { ...merged[0]!, status };
      expect(
        collect(
          [archived],
          [draft(chat("a"), "me", prediction), draft(meeting, "me")],
        ),
      ).toEqual([archived]);
    }
  });
  it("restricts later evidence to an active wait and its actual author", () => {
    const row = {
      ...draft(chat("a", "peer"), "me"),
      status: "active" as const,
    };
    const later = "2026-12-20T12:00:00Z";
    const reply = chat("b", "peer", later);
    expect(isFollowUp(row, reply, "me")).toBe(true);
    for (const wrong of [
      chat("b", "peer"),
      chat("b", "someone", later),
      chat("b", "me", later),
      meeting,
    ]) {
      expect(isFollowUp(row, wrong, "me")).toBe(false);
    }
    expect(isFollowUp({ ...row, status: "review" }, reply, "me")).toBe(false);
    expect(isFollowUp({ ...row, status: "done" }, reply, "me")).toBe(false);
    expect(isFollowUp({ ...row, lane: "mine" }, reply, "me")).toBe(false);
  });
  it("does not extend an earlier reply to cover a new promise or conflate recurring undated work", () => {
    const previous = draft(chat("a", "peer"), "me", prediction);
    const linked = {
      ...previous,
      status: "active" as const,
      evidence: chat("reply", "peer", "2026-12-19T13:00:00Z"),
    };
    const repeated = draft(
      chat("b", "peer", "2026-12-19T14:00:00Z"),
      "me",
      prediction,
    );
    const rows = collect([linked], [repeated]);
    expect(rows).toEqual([repeated, linked]);
    expect(mergeMention(rows, repeated.id, linked.id)).toEqual(rows);
    expect(
      collect(
        [draft(chat("a"), "me")],
        [draft(chat("b", "me", "2026-12-22T10:00:00Z"), "me")],
      ),
    ).toHaveLength(2);
  });
  it("notifies settings, prunes empty ledgers and clears only local commitments across accounts", () => {
    const first = ledgerKey("a", "t", "me");
    const second = ledgerKey("b", "t", "me");
    const rows = [draft(chat("a"), "me")];
    const changed = vi.fn();
    const stop = subscribeCommitmentLedgers(changed);
    try {
      localStorage.setItem("unrelated", "keep");
      expect(hasCommitmentLedgers()).toBe(false);
      saveLedger(first, [], rows);
      expect(hasCommitmentLedgers()).toBe(true);
      expect(readLedger(second)).toEqual([]);
      saveLedger(first, rows, []);
      expect(hasCommitmentLedgers()).toBe(false);
      saveLedger(first, [], rows);
      saveLedger(second, [], [draft(chat("b"), "me")]);
      expect(readLedger(first)).toEqual(rows);
      clearCommitmentLedgers();
      expect(changed).toHaveBeenCalledTimes(5);
      expect(hasCommitmentLedgers()).toBe(false);
      expect(readLedger(first)).toEqual([]);
      expect(readLedger(second)).toEqual([]);
      expect(() => saveLedger(first, rows, rows)).toThrow();
      expect(localStorage.getItem("unrelated")).toBe("keep");
    } finally {
      stop();
    }
  });
  it("separates account, space and actor, refuses stale writes and fails closed on corrupt data", () => {
    const key = ledgerKey("a", "t", "me");
    const rows = [draft(chat("a"), "me")];
    saveLedger(key, [], rows);
    expect(readLedger(key)).toEqual(rows);
    for (const other of [
      ledgerKey("b", "t", "me"),
      ledgerKey("a", "u", "me"),
      ledgerKey("a", "t", "you"),
    ])
      expect(readLedger(other)).toEqual([]);
    expect(() => saveLedger(key, [], [])).toThrow();
    clearAccountPreferenceKeys();
    expect(readLedger(key)).toEqual([]);
    localStorage.setItem(key, "[{}]");
    expect(() => readLedger(key)).toThrow();
    expect(() => saveLedger(key, [], rows)).toThrow();
    expect(localStorage.getItem(key)).toBe("[{}]");
    localStorage.setItem(key, JSON.stringify([{ ...rows[0]!, ownerId: 123 }]));
    expect(() => readLedger(key)).toThrow();
  });
  it("normalizes whitespace-only model owners to the source speaker", () => {
    const row = draft(chat("a"), "me", { ...prediction, owner: "   " });
    expect(row.owner).toBe("Alex");
    expect(row.ownerId).toBe("me");
    expect(row.lane).toBe("mine");
  });
  it("reconciles concurrent cross-tab edits without dropping either tab's changes", () => {
    const first = draft(chat("a"), "me", prediction);
    const second = draft(chat("b", "peer"), "me", prediction);
    const otherTabNew = draft(chat("c", "peer"), "me", {
      ...prediction,
      due: "2026-12-21",
    });
    const localNew = draft(chat("d"), "me", {
      ...prediction,
      due: "2026-12-22",
    });
    const base = [first, second];
    const current = [
      otherTabNew,
      {
        ...first,
        mentions: [
          ...first.mentions,
          ...draft(chat("e"), "me", prediction).mentions,
        ],
      },
    ];
    const editedFirst = {
      ...first,
      action: "Updated locally",
      status: "active" as const,
    };
    const desired = [localNew, editedFirst];
    const reconciled = reconcileLedger(base, current, desired);
    expect(reconciled.map((row) => row.id)).toEqual([
      localNew.id,
      otherTabNew.id,
      first.id,
    ]);
    const mergedFirst = reconciled.find((row) => row.id === first.id)!;
    expect(mergedFirst.action).toBe("Updated locally");
    expect(mergedFirst.status).toBe("active");
    expect(mergedFirst.mentions).toHaveLength(2);
  });
});
