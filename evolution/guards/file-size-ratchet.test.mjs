import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";

import {
  DEFAULT_BASELINE_PATH,
  DEFAULT_REPO_ROOT,
  NEW_FILE_MAX_LINES,
  buildIsolatedGitEnv,
  checkFileSizeRatchet,
  compareCodepoint,
  evaluateFileSizeRatchet,
  formatBaselineJson,
  formatCheckReport,
  loadBaseline,
  resolveCiPrBaseRef,
} from "../../scripts/file-size-ratchet.mjs";

describe("G1 production file-size ratchet guard", () => {
  test("live repository passes with zero file-size violations", () => {
    const ciBaseRef = resolveCiPrBaseRef(DEFAULT_REPO_ROOT);
    const result = checkFileSizeRatchet({
      rootDir: DEFAULT_REPO_ROOT,
      baselinePath: DEFAULT_BASELINE_PATH,
      ...(ciBaseRef ? { base: ciBaseRef } : {}),
    });
    assert.equal(result.ok, true, formatCheckReport(result));
    assert.deepEqual(result.violations, []);
    assert.equal(result.scopeMode, ciBaseRef ? "pr-touched" : "all");
    if (!ciBaseRef) {
      assert.deepEqual(result.warnings, []);
    }
    assert.ok(
      result.scannedCount > 1000,
      "expected >1000 scanned source files",
    );
    assert.ok(result.baselineCount > 0, "expected non-empty legacy baseline");
  });

  test("PR-aware CI base resolution passes untouched main drift while still blocking PR-touched overages", () => {
    const repo = fs.mkdtempSync(
      path.join(os.tmpdir(), "evo-file-size-pr-aware-"),
    );
    try {
      const runGit = (args) =>
        execFileSync(
          "git",
          [
            "-c",
            "safe.directory=*",
            "-c",
            "core.quotePath=false",
            "-c",
            "core.excludesFile=",
            ...args,
          ],
          {
            cwd: repo,
            encoding: "utf8",
            env: buildIsolatedGitEnv(process.env),
            stdio: ["ignore", "pipe", "pipe"],
          },
        );
      const write = (rel, content) => {
        const abs = path.join(repo, rel);
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, content, "utf8");
      };
      const lines = (n) =>
        `${Array.from({ length: n }, (_, i) => `export const x${i} = ${i};`).join("\n")}\n`;

      runGit(["init", "-q", "-b", "main"]);
      runGit(["config", "user.name", "Test"]);
      runGit(["config", "user.email", "test@example.invalid"]);

      const baselinePath = path.join(repo, "baseline.json");
      write("apps/web/src/untouched-drift.ts", lines(520));
      write("apps/web/src/clean.ts", lines(20));
      fs.writeFileSync(
        baselinePath,
        formatBaselineJson({
          version: 1,
          newFileMaxLines: NEW_FILE_MAX_LINES,
          legacyGrowthMargin: 50,
          files: {},
        }),
        "utf8",
      );
      runGit(["add", "."]);
      runGit(["commit", "-q", "-m", "chore: base with untouched drift"]);
      const mainSha = runGit(["rev-parse", "HEAD"]).trim();
      runGit(["update-ref", "refs/remotes/origin/main", mainSha]);

      // PR branch touches only clean.ts.
      runGit(["checkout", "-q", "-b", "feat/clean-pr"]);
      write("apps/web/src/clean.ts", lines(30));
      runGit(["add", "apps/web/src/clean.ts"]);
      runGit(["commit", "-q", "-m", "feat: clean pr edit"]);

      // Outside PR CI (GITHUB_BASE_REF unset): strict full-repo mode fails on untouched drift.
      assert.equal(resolveCiPrBaseRef(repo, {}), null);
      const strictRes = checkFileSizeRatchet({
        rootDir: repo,
        baselinePath,
      });
      assert.equal(strictRes.ok, false);
      assert.equal(strictRes.scopeMode, "all");
      assert.equal(strictRes.violations.length, 1);

      // Inside PR CI (GITHUB_BASE_REF=main): resolves origin/main, warns without blocking.
      const ciBaseRef = resolveCiPrBaseRef(repo, { GITHUB_BASE_REF: "main" });
      assert.equal(ciBaseRef, "origin/main");
      const prPass = checkFileSizeRatchet({
        rootDir: repo,
        baselinePath,
        base: ciBaseRef,
      });
      assert.equal(prPass.ok, true, formatCheckReport(prPass));
      assert.equal(prPass.scopeMode, "pr-touched");
      assert.deepEqual(prPass.violations, []);
      assert.equal(prPass.warnings.length, 1);
      assert.equal(prPass.warnings[0].path, "apps/web/src/untouched-drift.ts");

      // PR touching a >500 LOC file still fails in PR CI mode.
      write("apps/web/src/pr-oversized.ts", lines(510));
      const prFail = checkFileSizeRatchet({
        rootDir: repo,
        baselinePath,
        base: ciBaseRef,
      });
      assert.equal(prFail.ok, false);
      assert.equal(prFail.violations.length, 1);
      assert.equal(prFail.violations[0].path, "apps/web/src/pr-oversized.ts");
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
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
