import { describe, expect, it } from "vitest";

import { computerLogLine } from "../computer-log.js";

describe("computer log", () => {
  it("records request id and redacts a secret field", () => {
    const line = computerLogLine({
      requestId: "req-computer",
      method: "GET",
      path: "/healthz",
      status: 200,
      durationMs: 5,
      token: "secret-value",
    });
    expect(line).toContain('"requestId":"req-computer"');
    expect(line).toContain('"status":200');
    expect(line).not.toContain("secret-value");
  });
});
