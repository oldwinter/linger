import assert from "node:assert/strict";
import { describe, test } from "node:test";

import {
  DEFAULT_REPO_ROOT,
  SCORECARD_SCHEMA_VERSION,
  SEAM_IDS,
  evaluateRuntimeCouplingScorecard,
  formatScorecardMarkdown,
} from "../../scripts/local-runtime-coupling-scorecard.mjs";

describe("P1-11 6-seam local runtime-coupling & 24 GiB scorecard guard", () => {
  test("live repository satisfies all 6 co-optimization seam invariants", () => {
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
  });
});
