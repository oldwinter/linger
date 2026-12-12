import { describe, expect, it } from "vitest";

import { extensionLogLine } from "../src/extension-log.js";

describe("extension log", () => {
  it("records a safe request id and status", () => {
    const line = extensionLogLine({
      requestId: "req-extension",
      method: "GET",
      path: "/healthz",
      status: 200,
      durationMs: 1,
      token: "secret-value",
    });
    expect(line).toContain('"requestId":"req-extension"');
    expect(line).toContain('"status":200');
    expect(line).not.toContain("secret-value");
  });
});
