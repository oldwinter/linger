import { describe, expect, it } from "vitest";

describe("Matrix channel card", () => {
  it("has a dedicated settings surface", async () => {
    const module = await import("./matrix-channel-card");
    expect(module.MatrixChannelCard).toBeTypeOf("function");
  });
});
