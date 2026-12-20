import { afterEach, describe, expect, it, vi } from "vitest";

import {
  clearProfileReviewCards,
  createReviewCard,
  dueReviewCards,
  hasProfileReviewCards,
  hideReviewCard,
  markSourceChanged,
  rateReviewCard,
  reviewCardsStorageKey,
  toggleReviewCardPaused,
  undoLastRating,
  updateReviewCard,
  type ProfileReviewCardStore,
} from "./profile-review-cards";

const now = new Date("2026-12-21T00:00:00.000Z");
const source = {
  documentId: "doc-redacted",
  title: "Personal Wiki",
  excerpt: "A redacted passage about a durable preference.",
  revision: "rev-1",
};

afterEach(() => {
  vi.unstubAllGlobals();
});

function cardStore(): ProfileReviewCardStore {
  return createReviewCard(
    { cards: [] },
    {
      id: "card-1",
      kind: "qa",
      prompt: "What should be remembered?",
      answer: "The durable preference.",
      source,
      now,
    },
  );
}

describe("profile review card model", () => {
  it("creates active cards due immediately and returns only active due cards", () => {
    const store = cardStore();
    expect(store.cards[0]).toMatchObject({
      id: "card-1",
      status: "active",
      dueAt: now.toISOString(),
    });
    expect(dueReviewCards(store, now)).toHaveLength(1);
    expect(
      dueReviewCards(toggleReviewCardPaused(store, "card-1", now), now),
    ).toHaveLength(0);
  });

  it("schedules self-ratings and restores the prior schedule on undo", () => {
    const initial = cardStore();
    const rated = rateReviewCard(initial, "card-1", "good", now);
    expect(rated.cards[0]).toMatchObject({
      lastRating: "good",
      intervalDays: 2,
    });
    expect(new Date(rated.cards[0]!.dueAt).toISOString()).toBe(
      "2026-12-23T00:00:00.000Z",
    );
    const undone = undoLastRating(rated, now);
    expect(undone.cards[0]).toMatchObject({
      dueAt: now.toISOString(),
      intervalDays: 0,
    });
    expect(undone.lastRatingUndo).toBeUndefined();
  });

  it("supports individual editing, source-change flags, and hide after forget", () => {
    const edited = updateReviewCard(
      cardStore(),
      "card-1",
      {
        kind: "cloze",
        prompt: "A durable {{c1::preference}}.",
        answer: "preference",
      },
      now,
    );
    expect(edited.cards[0]).toMatchObject({
      kind: "cloze",
      prompt: "A durable {{c1::preference}}.",
      answer: "preference",
    });
    const flagged = markSourceChanged(edited, "card-1", true, now);
    expect(flagged.cards[0]?.sourceChanged).toBe(true);
    const hidden = hideReviewCard(flagged, "card-1", now);
    expect(hidden.cards[0]?.status).toBe("hidden");
    expect(dueReviewCards(hidden, now)).toHaveLength(0);
  });

  it("resumes a paused card without changing its schedule", () => {
    const paused = toggleReviewCardPaused(cardStore(), "card-1", now);
    const resumed = toggleReviewCardPaused(paused, "card-1", now);
    expect(paused.cards[0]?.status).toBe("paused");
    expect(resumed.cards[0]).toMatchObject({
      status: "active",
      dueAt: now.toISOString(),
    });
  });

  it("clears browser-stored cards without touching other storage", () => {
    const values = new Map<string, string>();
    const localStorage = {
      get length() {
        return values.size;
      },
      key(index: number) {
        return [...values.keys()][index] ?? null;
      },
      getItem(key: string) {
        return values.get(key) ?? null;
      },
      removeItem(key: string) {
        values.delete(key);
      },
      setItem(key: string, value: string) {
        values.set(key, value);
      },
    };
    vi.stubGlobal("window", { dispatchEvent: vi.fn(), localStorage });
    const key = reviewCardsStorageKey("tenant-redacted");
    window.localStorage.setItem(key, JSON.stringify(cardStore()));
    window.localStorage.setItem("unrelated", "keep");

    expect(hasProfileReviewCards()).toBe(true);
    clearProfileReviewCards();

    expect(window.localStorage.getItem(key)).toBeNull();
    expect(window.localStorage.getItem("unrelated")).toBe("keep");
    expect(hasProfileReviewCards()).toBe(false);
  });
});
