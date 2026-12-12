import { describe, expect, it } from "vitest";

import { createJsonLogger } from "@linger/service-kit/node";

import { logCliRequest } from "./cli-log.js";

describe("teamhub cli log", () => {
  it("records request id, status, and duration", () => {
    const lines: string[] = [];
    const logger = createJsonLogger({
      service: "linger-teamhub-cli",
      write: (line) => lines.push(line),
    });
    logCliRequest(logger, {
      requestId: "req-cli-123",
      method: "GET",
      path: "/v0/healthz",
      status: 200,
      durationMs: 8,
    });
    expect(lines[0]).toContain('"requestId":"req-cli-123"');
    expect(lines[0]).toContain('"durationMs":8');
  });
});
