import { describe, expect, it } from "vitest";

import { createJsonLogger } from "./json-logger.js";
import { logHttpRequest, requestIdFromHeader } from "./request-log.js";

describe("request log", () => {
  it("keeps a safe caller request id and replaces anything else", () => {
    expect(requestIdFromHeader("req-1234.abcd")).toBe("req-1234.abcd");
    expect(requestIdFromHeader("short")).toMatch(/^[0-9a-f-]{36}$/);
    expect(requestIdFromHeader("bad id\nvalue")).not.toContain("\n");
  });

  it("writes status and duration and redacts a secret field", () => {
    const lines: string[] = [];
    const logger = createJsonLogger({
      service: "fixture",
      write: (line) => lines.push(line),
    });
    logHttpRequest(logger, {
      requestId: "req-12345678",
      method: "GET",
      path: "/healthz",
      status: 200,
      durationMs: 4,
    });
    logger.log("info", "http.request", { token: "secret-value" });
    expect(lines[0]).toContain('"requestId":"req-12345678"');
    expect(lines[0]).toContain('"status":200');
    expect(lines[1]).toContain('"token":"[Redacted]"');
    expect(lines[1]).not.toContain("secret-value");
  });
});
