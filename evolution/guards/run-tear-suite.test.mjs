import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  checkTearKnownBugCeiling,
  checkTearModelInventory,
  discoverTearModels,
  normalizeTearJsonToFormalSummary,
} from "./run-tear-suite.mjs";

const GUARD_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(GUARD_DIR, "../..");
const RUNNER_PATH = path.join(GUARD_DIR, "run-tear-suite.mjs");
const COLLECTOR_PATH = path.join(REPO_ROOT, "evolution/collect-scorecard.mjs");

function withTempDir(files, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "evo-tear-suite-test-"));
  try {
    for (const [relPath, content] of Object.entries(files)) {
      const absPath = path.join(dir, relPath);
      fs.mkdirSync(path.dirname(absPath), { recursive: true });
      fs.writeFileSync(absPath, content, "utf8");
    }
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe("evolution/guards Tear recursive discovery and inventory ratchet", () => {
  test("live repo discovers all Tear models including depth >= 5 files (#1058)", () => {
    const res = checkTearModelInventory(REPO_ROOT);
    assert.equal(res.ok, true, res.violations.join("\n"));
    assert.ok(
      res.measured.count >= 19,
      `expected >= 19 Tear models, got ${res.measured.count}`,
    );
    for (const deepModel of [
      "apps/desktop/src/main/companion/pairing.tear.ts",
      "apps/node-services/src/agent/runner-gateway/local-mcp-relay.tear.ts",
      "apps/node-services/src/agent/runner-gateway/model-queue.tear.ts",
      "apps/node-services/src/agent/agent-features/agent-memory/coordinator.tear.ts",
      "apps/web/src/features/rooms/chat/voice-mode/voice-mode-controller.tear.ts",
    ]) {
      assert.ok(
        res.measured.models.includes(deepModel),
        `expected deep Tear model to be discovered: ${deepModel}`,
      );
    }
  });

  test("CLI --list --json discovers all Tear models cleanly", () => {
    const stdout = execFileSync(
      process.execPath,
      [RUNNER_PATH, "--list", "--json"],
      { encoding: "utf8" },
    );
    const parsed = JSON.parse(stdout);
    assert.ok(parsed.count >= 19);
    assert.equal(parsed.models.length, parsed.count);
  });

  test("discovers arbitrary nesting depth while skipping node_modules and dist", () => {
    withTempDir(
      {
        "apps/a/b/c/d/e/f/deep.tear.ts":
          'import { test } from "@anomaly/tear/mbt";',
        "apps/a/b/top.system.ts": 'import { system } from "@anomaly/tear/mbt";',
        "node_modules/pkg/ignored.tear.ts":
          'import { test } from "@anomaly/tear/mbt";',
        "apps/web/dist/ignored.tear.ts":
          'import { test } from "@anomaly/tear/mbt";',
      },
      (dir) => {
        const models = discoverTearModels(dir);
        assert.deepEqual(models, [
          "apps/a/b/c/d/e/f/deep.tear.ts",
          "apps/a/b/top.system.ts",
        ]);
      },
    );
  });

  test("fails inventory ratchet if Tear model count drops below monotonic floor", () => {
    withTempDir(
      {
        "apps/demo/only-one.tear.ts":
          'import { test } from "@anomaly/tear/mbt";',
      },
      (dir) => {
        const res = checkTearModelInventory(dir, { tear_model_min_count: 2 });
        assert.equal(res.ok, false);
        assert.match(res.violations[0], /Discovered 1 Tear model.*below.*2/);
      },
    );
  });

  test("enforces monotonic ceiling on Tear knownBug() masks on live repo and synthetic fixtures", () => {
    const live = checkTearKnownBugCeiling(REPO_ROOT);
    assert.equal(live.ok, true, live.violations.join("\n"));
    assert.deepEqual(
      live.measured["apps/chrome-extension/src/connection-broker.tear.ts"],
      ["transfer-handles-concurrent-takeover"],
    );

    withTempDir(
      {
        "apps/demo/masked.tear.ts": `
import { knownBug } from "@anomaly/tear/mbt";
// knownBug("ignored-comment-mask")
export function check() { knownBug("brand-new-masked-race"); }
`,
      },
      (dir) => {
        const blocked = checkTearKnownBugCeiling(dir, {
          tear_known_bug_sites: {},
        });
        assert.equal(blocked.ok, false);
        assert.match(blocked.violations[0], /brand-new-masked-race/);
      },
    );

    withTempDir(
      {
        "apps/demo/fixed.tear.ts": `import { assert } from "@anomaly/tear/mbt"; export const ok = true;`,
      },
      (dir) => {
        const retired = checkTearKnownBugCeiling(dir, {
          tear_known_bug_sites: { "apps/demo/fixed.tear.ts": ["old-race"] },
        });
        assert.equal(retired.ok, true);
        assert.equal(retired.ratchetDownCandidates.length, 1);
        assert.deepEqual(retired.ratchetDownCandidates[0].actual, []);
      },
    );
  });

  test("normalizes single-target and multi-target tear --json reports into collect-scorecard --formal format", () => {
    const singlePass = normalizeTearJsonToFormalSummary(
      {
        operation: "test",
        testId: "download-verified",
        target: "packages/local-installation/src/download.tear.ts",
        runs: 50,
        passed: 50,
        failedRuns: 0,
        masked: false,
        status: "pass",
      },
      ["packages/local-installation/src/download.tear.ts"],
    );
    assert.equal(singlePass.tla_violations, 0);
    assert.equal(singlePass.passed_models, 1);
    assert.equal(singlePass.results[0].status, "pass");

    const multiMixed = normalizeTearJsonToFormalSummary(
      {
        status: "fail",
        tests: [
          {
            test: "chrome-extension-broker",
            status: "pass",
            report: {
              testId: "chrome-extension-broker",
              target: "apps/chrome-extension/src/connection-broker.tear.ts",
              runs: 200,
              passed: 200,
              failedRuns: 0,
              masked: true,
              maskedBugs: { "transfer-handles-concurrent-takeover": 30 },
              status: "pass",
            },
          },
          {
            test: "savings-ledger",
            status: "fail",
            report: {
              testId: "savings-ledger",
              target:
                "apps/node-services/src/hybrid-router/savings-ledger.tear.ts",
              runs: 2,
              passed: 1,
              failedRuns: 1,
              masked: false,
              status: "fail",
              failure: {
                replayToken: "tpbt1_test_token",
                kind: {
                  name: "disk-ref-model-matches-memory",
                  message: "expected claude, observed gpt-5",
                },
              },
            },
          },
        ],
      },
      [
        "apps/chrome-extension/src/connection-broker.tear.ts",
        "apps/node-services/src/hybrid-router/savings-ledger.tear.ts",
      ],
    );

    assert.equal(multiMixed.discovered_models, 2);
    assert.equal(multiMixed.executed_models, 2);
    assert.equal(multiMixed.passed_models, 1);
    assert.equal(multiMixed.failed_models, 1);
    assert.equal(multiMixed.masked_models, 1);
    assert.equal(multiMixed.tla_violations, 1);
    assert.equal(multiMixed.results[1].status, "violated");
    assert.equal(multiMixed.results[1].replay_token, "tpbt1_test_token");

    // Verify end-to-end ingestion into evolution/collect-scorecard.mjs --formal
    withTempDir({}, (dir) => {
      const formalPath = path.join(dir, "formal-summary.json");
      const outPath = path.join(dir, "scorecard.json");
      fs.writeFileSync(formalPath, JSON.stringify(multiMixed, null, 2), "utf8");
      execFileSync(
        process.execPath,
        [
          COLLECTOR_PATH,
          "--offline",
          "--formal",
          formalPath,
          "--out",
          outPath,
          "--repo-root",
          REPO_ROOT,
        ],
        { encoding: "utf8" },
      );
      const scorecard = JSON.parse(fs.readFileSync(outPath, "utf8"));
      assert.equal(scorecard.pillars.capabilities.metrics.tla_violations, 1);
      assert.equal(scorecard.hard_invariants.checks.tla_violations.actual, 1);
      assert.equal(
        scorecard.hard_invariants.checks.tla_violations.status,
        "fail",
      );
      assert.equal(scorecard.hard_invariants.passed, false);
    });
  });
});
