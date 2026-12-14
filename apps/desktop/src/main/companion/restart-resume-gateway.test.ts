import { describe, expect, it } from "vitest";

import { ALLOWED_V0_ROUTE_SPECS } from "./allowed-routes.js";
import { isAllowedV0Route } from "./gateway.js";

describe("CompanionGateway restart-resume allowlist policy", () => {
  it("allows mobile manual resume and restart-resume settings routes", () => {
    expect(isAllowedV0Route("POST", "/v1/rooms/room-1/runs/run-1/resume")).toBe(
      true,
    );
    expect(
      isAllowedV0Route("GET", "/v1/tenants/tenant-1/restart-resume-settings"),
    ).toBe(true);
    expect(
      isAllowedV0Route("PUT", "/v1/tenants/tenant-1/restart-resume-settings"),
    ).toBe(true);
  });

  it("keeps desktop-only shutdown hint out of the companion allowlist", () => {
    for (const [, pattern] of ALLOWED_V0_ROUTE_SPECS) {
      expect(pattern.includes("/restart-resume-shutdown-hint")).toBe(false);
    }
    expect(
      isAllowedV0Route(
        "POST",
        "/v1/tenants/tenant-1/restart-resume-shutdown-hint",
      ),
    ).toBe(false);
  });
});
