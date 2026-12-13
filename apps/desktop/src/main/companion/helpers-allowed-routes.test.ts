import { describe, expect, it } from "vitest";
import { isAllowedV0Route } from "./gateway.js";

describe("LingerX Helpers companion allowed routes", () => {
  it("allows every Helper lifecycle, knowledge, handoff, and intake route while blocking mismatched methods", () => {
    const allowed: readonly (readonly [string, string])[] = [
      ["GET", "/v0/tenants/t1/agents/a1/archive-preview"],
      ["POST", "/v0/tenants/t1/agents/a1/archive"],
      ["POST", "/v0/tenants/t1/agents/a1/restore"],
      ["GET", "/v0/tenants/t1/agents/a1/helper-overview"],
      ["POST", "/v0/tenants/t1/agents/a1/goals/wi1/complete"],
      ["GET", "/v0/tenants/t1/agents/a1/knowledge-sources"],
      ["POST", "/v0/tenants/t1/agents/a1/knowledge-sources"],
      ["DELETE", "/v0/tenants/t1/agents/a1/knowledge-sources/aks1"],
      ["POST", "/v0/tenants/t1/agents/a1/handoffs/preview"],
      ["POST", "/v0/tenants/t1/agents/a1/handoffs"],
      ["GET", "/v0/tenants/t1/agents/a1/handoffs"],
      ["POST", "/v0/tenants/t1/helpers/intake-plan"],
      ["POST", "/v0/tenants/t1/helpers/from-conversation"],
    ];

    for (const [method, helperPath] of allowed) {
      expect(isAllowedV0Route(method, helperPath)).toBe(true);
    }

    expect(
      isAllowedV0Route("POST", "/v0/tenants/t1/agents/a1/archive-preview"),
    ).toBe(false);
    expect(isAllowedV0Route("DELETE", "/v0/tenants/t1/agents/a1/archive")).toBe(
      false,
    );
    expect(
      isAllowedV0Route("GET", "/v0/tenants/t1/helpers/from-conversation"),
    ).toBe(false);
  });
});
