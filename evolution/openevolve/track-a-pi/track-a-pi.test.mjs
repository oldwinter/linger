import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const TRACK_DIR = path.dirname(fileURLToPath(import.meta.url));
const SEED_PATH = path.join(TRACK_DIR, "seed_program.mjs");
const EVALUATOR_PATH = path.join(TRACK_DIR, "evaluator.py");
const VERIFY_PATH = path.join(TRACK_DIR, "verify_holdout.py");
const RUN_PILOT_PATH = path.join(TRACK_DIR, "run_pilot.py");
const DATASETS_DIR = path.join(TRACK_DIR, "datasets");

function runPython(code, extraArgs = []) {
  return spawnSync("python3", ["-c", code, ...extraArgs], {
    cwd: TRACK_DIR,
    encoding: "utf8",
    timeout: 20_000,
  });
}

function sha256File(filePath) {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

function assertFiniteMetricDict(metrics, label) {
  assert.equal(typeof metrics, "object", `${label} metrics must be an object`);
  assert.ok(
    Object.keys(metrics).length > 0,
    `${label} metrics must be non-empty`,
  );
  for (const [key, val] of Object.entries(metrics)) {
    assert.equal(
      typeof val,
      "number",
      `${label}.${key} must be a number, got ${typeof val}`,
    );
    assert.ok(
      Number.isFinite(val),
      `${label}.${key} must be finite, got ${String(val)}`,
    );
  }
}

test("train.json and holdout.json have zero ID/content overlap and match manifest SHA-256", () => {
  const trainPath = path.join(DATASETS_DIR, "train.json");
  const holdoutPath = path.join(DATASETS_DIR, "holdout.json");
  const manifestPath = path.join(DATASETS_DIR, "manifest.json");

  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  assert.equal(sha256File(trainPath), manifest.train.sha256);
  assert.equal(sha256File(holdoutPath), manifest.holdout.sha256);

  const train = JSON.parse(readFileSync(trainPath, "utf8"));
  const holdout = JSON.parse(readFileSync(holdoutPath, "utf8"));

  const trainItems = [...train.compaction_cases, ...train.thinking_gear_traces];
  const holdoutItems = [
    ...holdout.compaction_cases,
    ...holdout.thinking_gear_traces,
  ];
  assert.ok(trainItems.length >= 20, "train split must be substantive");
  assert.ok(holdoutItems.length >= 20, "holdout split must be substantive");

  const trainIds = new Set(trainItems.map((item) => item.id));
  for (const item of holdoutItems) {
    assert.ok(
      !trainIds.has(item.id),
      `Leak detected: duplicate ID ${item.id} in train and holdout`,
    );
  }

  const contentHash = (item) => {
    const copy = { ...item };
    delete copy.id;
    return createHash("sha256").update(JSON.stringify(copy)).digest("hex");
  };
  const trainHashes = new Set(trainItems.map(contentHash));
  for (const item of holdoutItems) {
    assert.ok(
      !trainHashes.has(contentHash(item)),
      `Leak detected: duplicate content hash for ${item.id}`,
    );
  }

  // Also ensure evaluator.py never references holdout.json in code paths.
  const evaluatorSrc = readFileSync(EVALUATOR_PATH, "utf8");
  const codeLines = evaluatorSrc
    .split("\n")
    .filter(
      (line) =>
        !line.trim().startsWith("#") &&
        !line.includes("NEVER touches") &&
        !line.includes("Holdout verification"),
    );
  assert.ok(
    !codeLines.some((line) => line.includes("holdout.json")),
    "evaluator.py must never load holdout.json",
  );
});

test("evaluate_stage1 rejects syntax errors, forbidden APIs, outer edits, and invariant violations with diagnostics", () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "track-a-pi-stage1-"));
  const seedText = readFileSync(SEED_PATH, "utf8");
  try {
    const cases = [
      {
        name: "syntax_error",
        content: seedText.replace(
          "const UI_OBS_RECENT_RECEIPT_LIMIT = 16;",
          "const UI_OBS_RECENT_RECEIPT_LIMIT = {{{;",
        ),
        expectedToken: "syntax",
      },
      {
        name: "forbidden_network_api",
        content: seedText.replace(
          "const UI_OBS_RECENT_RECEIPT_LIMIT = 16;",
          "const UI_OBS_RECENT_RECEIPT_LIMIT = 16; const _x = fetch;",
        ),
        expectedToken: "Forbidden",
      },
      {
        name: "outer_contract_tamper",
        content: seedText.replace(
          "export const SEED_CONTRACT_VERSION = 1;",
          "export const SEED_CONTRACT_VERSION = 999;",
        ),
        expectedToken: "outside EVOLVE-BLOCK",
      },
      {
        name: "broken_hard_invariant",
        content: seedText.replace(
          "if (state.needsPlanning || state.consecutiveCleanUiTurns < 1) {",
          "if (false) {",
        ),
        expectedToken: "Turn 0",
      },
    ];

    for (const tc of cases) {
      const candidatePath = path.join(tmpDir, `${tc.name}.mjs`);
      writeFileSync(candidatePath, tc.content, "utf8");
      const proc = runPython(
        `
import json, sys
import evaluator
res = evaluator.evaluate_stage1(sys.argv[1])
print(json.dumps({"metrics": res.metrics, "artifacts": res.artifacts}))
`,
        [candidatePath],
      );
      assert.equal(
        proc.status,
        0,
        `${tc.name} python invocation failed: ${proc.stderr}`,
      );
      const parsed = JSON.parse(proc.stdout);
      assert.equal(
        parsed.metrics.stage1_passed,
        0,
        `${tc.name} must fail Stage 1`,
      );
      assert.equal(
        parsed.metrics.combined_score,
        0,
        `${tc.name} must score 0.0`,
      );
      const diag = String(parsed.artifacts.failure_diagnostics ?? "");
      assert.ok(
        diag.toLowerCase().includes(tc.expectedToken.toLowerCase()),
        `${tc.name} diagnostic should mention "${tc.expectedToken}", got: ${diag}`,
      );
    }
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("baseline seed_program.mjs produces finite deterministic metrics on evaluator.py, verify_holdout.py, and run_pilot.py --dry-run", () => {
  const evalProc = runPython(
    `
import json, sys
import evaluator
res = evaluator.evaluate(sys.argv[1])
print(json.dumps({"metrics": res.metrics, "artifacts": res.artifacts}))
`,
    [SEED_PATH],
  );
  assert.equal(evalProc.status, 0, `evaluator.py failed: ${evalProc.stderr}`);
  const evalData = JSON.parse(evalProc.stdout);
  assert.equal(evalData.metrics.stage1_passed, 1);
  assert.equal(evalData.metrics.stage2_passed, 1);
  assertFiniteMetricDict(evalData.metrics, "evaluator");
  assert.ok(
    evalData.metrics.combined_score > 0.3 &&
      evalData.metrics.combined_score < 0.9,
    `Baseline score should leave optimization headroom, got ${evalData.metrics.combined_score}`,
  );
  assert.ok(
    typeof evalData.artifacts.failure_diagnostics === "string" &&
      evalData.artifacts.failure_diagnostics.length > 0,
    "Stage 2 must return failure_diagnostics artifact",
  );

  // verify_holdout.py baseline vs baseline returns exit code 10 (hold_for_human / neutral)
  const holdoutProc = spawnSync(
    "python3",
    [VERIFY_PATH, "--baseline", SEED_PATH, "--candidate", SEED_PATH, "--json"],
    { cwd: TRACK_DIR, encoding: "utf8", timeout: 20_000 },
  );
  assert.equal(
    holdoutProc.status,
    10,
    `verify_holdout self-check expected exit 10 (hold_for_human), got ${holdoutProc.status}: ${holdoutProc.stderr}`,
  );
  const holdoutReport = JSON.parse(holdoutProc.stdout);
  assert.equal(holdoutReport.isolation.ok, true);
  assert.equal(holdoutReport.verdict.decision, "hold_for_human");
  assert.equal(holdoutReport.verdict.holdout_delta, 0);
  assertFiniteMetricDict(
    holdoutReport.baseline.train.metrics,
    "holdoutReport.baseline.train",
  );
  assertFiniteMetricDict(
    holdoutReport.baseline.holdout.metrics,
    "holdoutReport.baseline.holdout",
  );

  // run_pilot.py --dry-run exits 0 with finite baseline train + holdout metrics
  const dryRunProc = spawnSync("python3", [RUN_PILOT_PATH, "--dry-run"], {
    cwd: TRACK_DIR,
    encoding: "utf8",
    timeout: 20_000,
  });
  assert.equal(
    dryRunProc.status,
    0,
    `run_pilot.py --dry-run failed: ${dryRunProc.stderr}`,
  );
  const dryRunData = JSON.parse(dryRunProc.stdout);
  assert.equal(dryRunData.mode, "dry_run");
  assert.equal(dryRunData.isolation.ok, true);
  assertFiniteMetricDict(dryRunData.train_metrics, "dryRun.train");
  assertFiniteMetricDict(dryRunData.holdout_metrics, "dryRun.holdout");
});
