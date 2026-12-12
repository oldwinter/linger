import { describe, expect, it } from "vitest";

import { createJsonLogger } from "@linger/service-kit/node";

import { logDesktopRequest } from "./desktop-log.js";

describe("desktop log", () => {
  it("records request id, status, and duration", () => {
    const lines: string[] = [];
    const logger = createJsonLogger({
      service: "linger-desktop",
      write: (line) => lines.push(line),
    });
    logDesktopRequest(logger, {
      requestId: "req-desktop1",
      method: "GET",
      path: "/healthz",
      status: 200,
      durationMs: 2,
    });
    expect(lines[0]).toContain('"requestId":"req-desktop1"');
    expect(lines[0]).toContain('"durationMs":2');
  });
});
