import { describe, expect, it } from "vitest";

import { safeDecodeURIComponent } from "./safe-decode-uri-component";

describe("safeDecodeURIComponent", () => {
  it("decodes valid percent-encoded strings", () => {
    expect(safeDecodeURIComponent("room%20alpha")).toBe("room alpha");
    expect(safeDecodeURIComponent("%E4%BD%A0%E5%A5%BD")).toBe("\u4f60\u597d");
  });

  it("returns raw value without throwing on malformed percent-encoding", () => {
    expect(safeDecodeURIComponent("%E0%A4%A")).toBe("%E0%A4%A");
    expect(safeDecodeURIComponent("%")).toBe("%");
    expect(safeDecodeURIComponent("room-%ZZ-chat")).toBe("room-%ZZ-chat");
  });
});
