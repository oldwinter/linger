import { describe, expect, it } from "vitest";

import {
  canRedoDraft,
  canUndoDraft,
  commitDraftChange,
  createDraftHistory,
  MAX_DRAFT_HISTORY_ENTRIES,
  redoDraft,
  resetDraftHistory,
  undoDraft,
} from "../draft-history";

describe("draft-history unified Undo/Redo", () => {
  it("unifies property edits and body edits in a single undo/redo timeline", () => {
    let state = createDraftHistory("---\ntitle: A\n---\n\nBody 1");
    expect(canUndoDraft(state)).toBe(false);
    expect(canRedoDraft(state)).toBe(false);

    // Property edit
    state = commitDraftChange(state, "---\ntitle: B\n---\n\nBody 1", {
      coalesceKey: "prop-text:title",
      now: 1000,
    });
    // Body edit (different coalesceKey -> distinct undo step even within window)
    state = commitDraftChange(state, "---\ntitle: B\n---\n\nBody 2", {
      coalesceKey: "para:0",
      now: 1100,
    });
    // Rapid continuation in same paragraph -> coalesces into the same step
    state = commitDraftChange(state, "---\ntitle: B\n---\n\nBody 23", {
      coalesceKey: "para:0",
      now: 1200,
    });

    expect(state.present).toBe("---\ntitle: B\n---\n\nBody 23");
    expect(state.past).toEqual([
      "---\ntitle: A\n---\n\nBody 1",
      "---\ntitle: B\n---\n\nBody 1",
    ]);

    // First undo reverts body edit back to property-edited state
    state = undoDraft(state);
    expect(state.present).toBe("---\ntitle: B\n---\n\nBody 1");
    expect(canRedoDraft(state)).toBe(true);

    // Second undo reverts property edit back to original
    state = undoDraft(state);
    expect(state.present).toBe("---\ntitle: A\n---\n\nBody 1");
    expect(canUndoDraft(state)).toBe(false);

    // Redo replays property edit then body edit
    state = redoDraft(state);
    expect(state.present).toBe("---\ntitle: B\n---\n\nBody 1");
    state = redoDraft(state);
    expect(state.present).toBe("---\ntitle: B\n---\n\nBody 23");
    expect(canRedoDraft(state)).toBe(false);
  });

  it("clears redo stack on new commit, bounds history length, and resets cleanly", () => {
    let state = createDraftHistory("v0");
    state = commitDraftChange(state, "v1", { now: 1000 });
    state = commitDraftChange(state, "v2", { now: 2000 });
    state = undoDraft(state);
    expect(canRedoDraft(state)).toBe(true);

    state = commitDraftChange(state, "v2-alt", { now: 3000 });
    expect(canRedoDraft(state)).toBe(false);
    expect(state.present).toBe("v2-alt");

    for (let i = 0; i < MAX_DRAFT_HISTORY_ENTRIES + 25; i += 1) {
      state = commitDraftChange(state, `step-${i}`, { now: 4000 + i * 1000 });
    }
    expect(state.past.length).toBe(MAX_DRAFT_HISTORY_ENTRIES);

    const reset = resetDraftHistory("clean");
    expect(reset.present).toBe("clean");
    expect(reset.past).toEqual([]);
    expect(reset.future).toEqual([]);
  });
});
