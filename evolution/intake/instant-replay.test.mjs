import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { it } from "node:test";
import { processReplayInbox } from "./instant-replay.mjs";
import { validateFinding } from "./finding-schema.mjs";

function setup(t) {
  const folder = mkdtempSync(path.join(os.tmpdir(), "linger-replay-"));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const key = randomUUID();
  return {
    folder,
    request: path.join(folder, key + ".request.json"),
    result: path.join(folder, key + ".result.json"),
    finding: path.join(folder, "findings", key + ".json"),
  };
}

it("stages a validated finding offline and publishes a single matching receipt", (t) => {
  const { folder, request, result, finding } = setup(t);
  const input = {
    expected: 1,
    events: ["offline", "not_sent", "online"].map((kind, ms) => ({
      kind,
      ms,
      ref: 0,
    })),
  };
  const id = "a".repeat(32);
  const candidate = {
    source: "mobile/upsertRoomMessageLocked",
    version: "b".repeat(40),
    executed: Date.now(),
    counts: [0, 0, 0],
  };
  writeFileSync(
    request,
    JSON.stringify({ replay: { id, input }, repro_command: "private" }),
  );
  const project = () => ({ id, input, candidate });
  assert.deepEqual(processReplayInbox(folder, project), {
    staged: 1,
    failed: 0,
  });
  assert.deepEqual(JSON.parse(readFileSync(result, "utf8")), {
    id,
    input,
    candidate,
  });
  const raw = readFileSync(finding, "utf8");
  assert.ok(!raw.includes("private"));
  assert.ok(validateFinding(JSON.parse(raw)).valid);
  assert.deepEqual(
    processReplayInbox(folder, () => assert.fail()),
    { staged: 0, failed: 0 },
  );
});
it("skips incomplete writes and keeps projection failures out of findings", (t) => {
  const { folder, request, result } = setup(t);
  writeFileSync(request, "");
  assert.deepEqual(
    processReplayInbox(folder, () => assert.fail()),
    { staged: 0, failed: 0 },
  );
  writeFileSync(request, "{}");
  assert.deepEqual(
    processReplayInbox(folder, () => {
      throw new Error("private");
    }),
    { staged: 0, failed: 1 },
  );
  assert.deepEqual(JSON.parse(readFileSync(result, "utf8")), { failed: true });
  assert.deepEqual(readdirSync(path.join(folder, "findings")), []);
});
