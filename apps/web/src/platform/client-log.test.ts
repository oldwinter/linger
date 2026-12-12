import { describe, expect, it } from "vitest";

import { clientLogLine, requestIdForFetch } from "./client-log.js";

describe("web client log", () => {
  it("keeps a safe request id and drops a secret field", () => {
    const line = clientLogLine("http.request", {
      requestId: "req-12345678",
      method: "GET",
      path: "/healthz",
      status: 200,
      durationMs: 3,
      token: "secret-value",
    });
    expect(line).toContain('"requestId":"req-12345678"');
    expect(line).toContain('"status":200');
    expect(line).not.toContain("secret-value");
  });

  it("reads the request id header", () => {
    const headers = new Headers({ "x-request-id": "req-abcdef12" });
    expect(requestIdForFetch(headers)).toBe("req-abcdef12");
  });
});
