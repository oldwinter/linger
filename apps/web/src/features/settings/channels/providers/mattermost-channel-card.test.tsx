import { describe, expect, it } from "vitest";

describe("Mattermost channel card", () => {
  it("has a dedicated settings surface", async () => {
    const module = await import("./mattermost-channel-card");
    expect(module.MattermostChannelCard).toBeTypeOf("function");
  });
});
