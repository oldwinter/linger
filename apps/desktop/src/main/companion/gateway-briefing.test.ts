import { expect, it } from "vitest";
import {
  DEFAULT_UPSTREAM_HEADER_TIMEOUT_MS,
  isAllowedV0Route,
  resolveUpstreamHeaderTimeoutMs,
} from "./gateway.js";

it("allows slow local speech on the pinned briefing route only", () => {
  const path = "/v0/tenants/ten_1/pinned-widgets/card/briefing";
  expect(isAllowedV0Route("POST", path)).toBe(true);
  expect(isAllowedV0Route("GET", path)).toBe(false);
  expect(resolveUpstreamHeaderTimeoutMs("POST", path)).toBe(35_000);
  expect(resolveUpstreamHeaderTimeoutMs("GET", path)).toBe(
    DEFAULT_UPSTREAM_HEADER_TIMEOUT_MS,
  );
  expect(isAllowedV0Route("POST", path)).toBe(true);
  expect(isAllowedV0Route("GET", path)).toBe(false);
  expect(resolveUpstreamHeaderTimeoutMs("POST", path + "/extra")).toBe(
    DEFAULT_UPSTREAM_HEADER_TIMEOUT_MS,
  );
});
