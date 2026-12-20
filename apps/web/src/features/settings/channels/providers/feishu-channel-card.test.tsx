import { describe, expect, it } from "vitest";

import { feishuRegionFromBinding } from "./feishu-channel-card";

describe("Feishu region editing", () => {
  it("preserves an existing Lark binding and defaults new bindings to Feishu", () => {
    expect(
      feishuRegionFromBinding({
        id: "imc_mock",
        provider: "feishu",
        enabled: true,
        region: "lark",
        runtime_status: "connected",
        created_at: "2026-12-20T00:00:00Z",
        updated_at: "2026-12-20T00:00:00Z",
      }),
    ).toBe("lark");
    expect(feishuRegionFromBinding(undefined)).toBe("feishu");
  });
});
