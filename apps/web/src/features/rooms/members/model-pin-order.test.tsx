import { describe, expect, it } from "vitest";

import {
  modelPinKey,
  modelPinScope,
  movePinnedModel,
  readModelPins,
  writeModelPins,
} from "./model-pin-order";

describe("chat model pin order", () => {
  it("keeps hidden slots while the third visible pin moves first and back", () => {
    const order = ["a", "hidden", "b", "c", "missing"];
    const moved = movePinnedModel(order, ["a", "b", "c"], "c", "a");
    expect(moved).toEqual(["c", "hidden", "a", "b", "missing"]);
    expect(movePinnedModel(moved, ["c", "a", "b"], "c", "b")).toEqual(order);
    expect(movePinnedModel(order, ["a", "b"], "c", "b")).toBe(order);
    expect(movePinnedModel(order, ["a", "b"], "a", "missing")).toBe(order);
  });

  it("isolates the owner, tenant, computer, writable grant and runtime, and never stores raw identifiers", () => {
    const parts = ["owner", "tenant", "computer", "grant", "pi"];
    const scope = modelPinScope(parts)!;
    for (const index of parts.keys()) {
      const changed = [...parts];
      changed[index] = "other";
      expect(modelPinScope(changed)).not.toBe(scope);
      changed[index] = " ";
      expect(modelPinScope(changed)).toBeUndefined();
    }
    const pins = ["alpha/model", "beta/model"].map(modelPinKey);
    expect(new Set(pins).size).toBe(2);
    expect(writeModelPins(scope, pins)).toBe(true);
    expect(readModelPins(scope)).toEqual(pins);
    expect(scope + localStorage.getItem(scope)).not.toMatch(
      /owner|tenant|computer|grant|alpha|beta|\//u,
    );
    expect(writeModelPins(scope, [])).toBe(true);
    expect(localStorage.getItem(scope)).toBeNull();
  });

  it("ignores malformed entries and duplicate IDs without creating catalog rows", () => {
    const key = modelPinKey("a");
    const scope = modelPinScope(["user", "team", "mac", "folder", "codex"])!;
    localStorage.setItem(scope, JSON.stringify([{}, key, key, "/demo/path"]));
    expect(readModelPins(scope)).toEqual([key]);
    localStorage.setItem(scope, "{");
    expect(readModelPins(scope)).toEqual([]);
    localStorage.removeItem(scope);
  });
});
