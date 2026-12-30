import { describe, expect, it } from "vitest";
import { computerLabelText } from "./computer-label";

describe("computerLabelText", () => {
  it("combines a known display name with a short stable id", () => {
    expect(computerLabelText("comp_abcdefgh", "MacBook Pro", "Computer")).toBe(
      "MacBook Pro · abcdefgh",
    );
  });

  it("falls back to the full stable id when no display name is known", () => {
    expect(computerLabelText("comp_b", undefined, "Computer")).toBe(
      "Computer · comp_b",
    );
  });
});
