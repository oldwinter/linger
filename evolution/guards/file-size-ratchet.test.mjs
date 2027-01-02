import assert from "node:assert/strict";
import fs from "node:fs";
import { describe, test } from "node:test";

import {
  DEFAULT_BASELINE_PATH,
  DEFAULT_REPO_ROOT,
  NEW_FILE_MAX_LINES,
  checkFileSizeRatchet,
  compareCodepoint,
  evaluateFileSizeRatchet,
  formatBaselineJson,
  formatCheckReport,
  loadBaseline,
} from "../../scripts/file-size-ratchet.mjs";

describe("G1 production file-size ratchet guard", () => {
  test("live repository passes with zero file-size violations", () => {
    const result = checkFileSizeRatchet({
      rootDir: DEFAULT_REPO_ROOT,
      baselinePath: DEFAULT_BASELINE_PATH,
    });
    assert.equal(result.ok, true, formatCheckReport(result));
    assert.deepEqual(result.violations, []);
    assert.ok(
      result.scannedCount > 1000,
      "expected >1000 scanned source files",
    );
    assert.ok(result.baselineCount > 0, "expected non-empty legacy baseline");
  });

  test("committed baseline JSON is deterministically sorted, canonical, and strictly > 500 LOC", () => {
    const raw = fs
      .readFileSync(DEFAULT_BASELINE_PATH, "utf8")
      .replaceAll("\r\n", "\n");
    const parsed = loadBaseline(DEFAULT_BASELINE_PATH);
    assert.equal(parsed.newFileMaxLines, 500);
    const canonical = formatBaselineJson(parsed);
    assert.equal(
      canonical.includes("\r"),
      false,
      "formatted baseline must be LF-only",
    );
    assert.equal(raw, canonical);
    const keys = Object.keys(parsed.files);
    assert.deepEqual(keys, [...keys].sort(compareCodepoint));
    for (const [filePath, lines] of Object.entries(parsed.files)) {
      assert.ok(
        lines > parsed.newFileMaxLines,
        `${filePath} (${lines}) must exceed ${parsed.newFileMaxLines}`,
      );
    }
  });

  test("catches new > 500 LOC files and legacy > baseline + 50 growth while permitting deletes and shrinks", () => {
    const baseline = {
      version: 1,
      newFileMaxLines: NEW_FILE_MAX_LINES,
      legacyGrowthMargin: 50,
      files: {
        "apps/web/src/deleted.ts": 900,
        "apps/web/src/legacy.ts": 700,
      },
    };
    const passRes = evaluateFileSizeRatchet(
      {
        "apps/web/src/legacy.ts": 750,
        "apps/web/src/new-ok.ts": NEW_FILE_MAX_LINES,
      },
      baseline,
    );
    assert.equal(passRes.ok, true);

    const failRes = evaluateFileSizeRatchet(
      {
        "apps/web/src/legacy.ts": 751,
        "apps/web/src/new-bad.ts": NEW_FILE_MAX_LINES + 1,
      },
      baseline,
    );
    assert.equal(failRes.ok, false);
    assert.deepEqual(
      failRes.violations.map((v) => [v.path, v.kind, v.overage]),
      [
        ["apps/web/src/legacy.ts", "legacy_file_exceeds_limit", 1],
        ["apps/web/src/new-bad.ts", "new_file_exceeds_limit", 1],
      ],
    );
  });
});
