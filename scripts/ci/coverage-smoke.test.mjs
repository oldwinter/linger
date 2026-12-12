import assert from "node:assert/strict";
import test from "node:test";

import { computerLogLine } from "../../apps/computer/computer-log.ts";
import { extensionLogLine } from "../../apps/chrome-extension/src/extension-log.ts";

const event = {
  requestId: "req-coverage",
  method: "GET",
  path: "/healthz",
  status: 200,
  durationMs: 1,
  token: "secret-value",
};

test("computer and extension request logs redact secrets", () => {
  assert.equal(computerLogLine(event).includes("secret-value"), false);
  assert.equal(extensionLogLine(event).includes("req-coverage"), true);
  assert.equal(extensionLogLine(event).includes("secret-value"), false);
});
