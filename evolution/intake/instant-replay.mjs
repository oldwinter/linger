// Local, one-shot intake. An operator supplies the trusted, clean-checkout
// runner. No command, path, prose or issue destination comes from the case.
import { execFileSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { ingestFindings } from "./ingest-findings.mjs";

const requestName =
  /^([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\.request\.json$/;

function publish(file, data) {
  const temp = file + ".tmp";
  writeFileSync(temp, JSON.stringify(data) + "\n", { mode: 0o600, flag: "wx" });
  renameSync(temp, file);
}

export function processReplayInbox(folder, project) {
  const results = { staged: 0, failed: 0 };
  const findings = path.join(folder, "findings");
  mkdirSync(findings, { recursive: true, mode: 0o700 });
  if (!lstatSync(findings).isDirectory())
    throw new Error("Invalid findings directory");
  for (const name of readdirSync(folder)) {
    const key = requestName.exec(name)?.[1];
    if (!key) continue;
    const out = path.join(folder, key + ".result.json");
    if (existsSync(out)) continue;
    const file = path.join(folder, name);
    const stat = lstatSync(file);
    // A browser creates an empty placeholder before closing the writable.
    if (!stat.isFile() || stat.size === 0) continue;
    try {
      if (stat.size > 32768) throw new Error("Oversized request");
      const raw = readFileSync(file);
      // The compiled projector rejects unknown frame fields. Build the
      // finding from its canonical output, never from Android export prose.
      const { id, input, candidate } = project(raw);
      if (
        !/^[0-9a-f]{32}$/.test(id) ||
        !/^([0-9a-f]{40})$/.test(candidate.version) ||
        candidate.source !== "mobile/upsertRoomMessageLocked" ||
        input.expected !== 1 ||
        candidate.counts.length !== input.events.length
      )
        throw new Error("Invalid projection");
      const payload = JSON.stringify({ replay: { id, input } });
      const finding = {
        schema_version: 1,
        source: "dogfood-probe",
        severity: "p2",
        autonomy_tier: "yellow",
        owner_role: "mobile-expert",
        upstream_touch_risk: "medium",
        created_at: new Date(candidate.executed).toISOString(),
        title: "Verify one mobile message across reconnect",
        summary:
          "Expected exactly one visible message. Isolated projection only, no transport or queue execution. Input: " +
          JSON.stringify(input),
        repro_command: "echo '" + payload + "' | ./instant-replay",
      };
      // An explicit offline issue list prevents even a read through gh.
      const report = ingestFindings([finding], {
        existingIssues: [],
        dryRun: true,
      });
      if (report.counts.planned_create !== 1)
        throw new Error("Intake rejected the finding");
      publish(path.join(findings, key + ".json"), finding);
      publish(out, { id, input, candidate });
      results.staged++;
    } catch {
      publish(out, { failed: true });
      results.failed++;
    }
  }
  return results;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  const [folder, runner] = process.argv.slice(2);
  if (!folder || !runner)
    throw new Error(
      "Usage: node evolution/intake/instant-replay.mjs <private inbox> <trusted runner binary>",
    );
  const results = processReplayInbox(path.resolve(folder), (raw) =>
    JSON.parse(
      execFileSync(path.resolve(runner), [], {
        input: raw,
        encoding: "utf8",
        timeout: 10000,
        maxBuffer: 32768,
        stdio: ["pipe", "pipe", "pipe"],
      }),
    ),
  );
  process.stdout.write(JSON.stringify(results) + "\n");
  if (results.failed > 0) process.exitCode = 1;
}
