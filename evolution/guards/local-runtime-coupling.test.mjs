import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";

import {
  DEFAULT_REPO_ROOT,
  GATE_CAPS,
  SAFE_24GIB_CEILING_BYTES,
  SCORECARD_SCHEMA_VERSION,
  SEAM_IDS,
  checkSeam6ScorecardHygiene,
  evaluateRuntimeCouplingScorecard,
  formatScorecardMarkdown,
} from "../../scripts/local-runtime-coupling-scorecard.mjs";

describe("P1-11 6-seam local runtime-coupling & 24 GiB scorecard guard", () => {
  test("live repository satisfies all 6 co-optimization seam invariants and fails closed on missing gate files", () => {
    const report = evaluateRuntimeCouplingScorecard(DEFAULT_REPO_ROOT);
    const md = formatScorecardMarkdown(report);
    assert.equal(report.schema_version, SCORECARD_SCHEMA_VERSION, md);
    assert.equal(report.overall_status, "pass", md);
    assert.deepEqual(Object.keys(report.seams), [...SEAM_IDS]);
    for (const seamId of SEAM_IDS) {
      assert.equal(
        report.seams[seamId].status,
        "pass",
        `${seamId} violations: ${report.seams[seamId].violations.join("; ")}`,
      );
      assert.deepEqual(report.seams[seamId].violations, []);
    }
    assert.equal(
      report.seams.seam_2_thinking_gears_compaction.contracts
        .reaction_gear_tokens,
      96,
    );
    assert.equal(
      report.seams.seam_3_memory_arbiter_stall_abort.contracts
        .safe_24gib_budget_bytes,
      SAFE_24GIB_CEILING_BYTES,
    );
    const gateCounts =
      report.seams.seam_6_scorecard_regression_gate.contracts
        .gate_file_line_counts;
    assert.deepEqual(Object.keys(gateCounts), Object.keys(GATE_CAPS));
    for (const [rel, cap] of Object.entries(GATE_CAPS)) {
      assert.ok(gateCounts[rel] > 0 && gateCounts[rel] <= cap, rel);
    }

    const emptyTmp = fs.mkdtempSync(path.join(os.tmpdir(), "lx-p111-guard-"));
    try {
      const prior = Object.fromEntries(
        SEAM_IDS.slice(0, 5).map((id) => [id, report.seams[id]]),
      );
      const draft = { schema_version: SCORECARD_SCHEMA_VERSION, seams: prior };
      const res = checkSeam6ScorecardHygiene(draft, { repoRoot: emptyTmp });
      assert.equal(res.status, "fail");
    } finally {
      fs.rmSync(emptyTmp, { recursive: true, force: true });
    }
  });
});
