import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import {
  V090_MIGRATION_CUTOFF,
  assertSafeOutputPath,
  auditMigrationsSinceV090,
  databaseRehearsalResult,
  parseArgs,
  renderRehearsalMarkdown,
  simulateStablePromotionPolicy,
} from "./rehearse-stable-upgrade.mjs";

const repoRoot = fileURLToPath(new URL("../..", import.meta.url));
const cliPath = path.join(repoRoot, "scripts/ci/rehearse-stable-upgrade.mjs");
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("stable v0.9.0 -> HEAD upgrade & rollback rehearsal (C9-4)", () => {
  it("audits real TeamHub migrations since v0.9.0 (01015) and flags forward-only barriers", () => {
    const audit = auditMigrationsSinceV090();
    expect(audit.cutoffVersion).toBe(V090_MIGRATION_CUTOFF);
    expect(audit.latestVersion).toBeGreaterThanOrEqual(1043);
    expect(audit.totalForwardCount).toBeGreaterThanOrEqual(26);
    expect(audit.requiresLogicalBackupForFullRollback).toBe(true);
    const barrierVersions = audit.forwardOnlyBarriers.map((b) => b.version);
    expect(barrierVersions).toContain(1034);
    expect(barrierVersions).toContain(1035);
  });

  it("requires the named Go test to pass and the database wrapper to exit cleanly", () => {
    const test = "TestStableV090UpgradeAndRollbackRehearsal";
    const event = (action: string, name = test) =>
      JSON.stringify({
        Time: "2026-12-26T00:00:00Z",
        Action: action,
        Test: name,
      });
    const result = (stdout: string, status = 0) =>
      databaseRehearsalResult({ stdout, status });
    expect(result("")).toMatchObject({ ok: false });
    expect(result(event("skip"))).toMatchObject({ ok: false });
    expect(result(event("pass", "TestFreshPostgresMigration"))).toMatchObject({
      ok: false,
    });
    expect(result(event("pass"), 9)).toMatchObject({ ok: false, exitCode: 9 });
    expect(result("starting cluster\n" + event("pass"))).toMatchObject({
      ok: true,
    });
  });

  it("rejects duplicate or missing baseline migration fixtures", () => {
    const badDir = makeTempDir("linger-mig-audit-");
    writeFileSync(
      path.join(badDir, "01016_missing_cutoff.sql"),
      "-- +goose Up\nSELECT 1;\n-- +goose Down\nSELECT 1;\n",
    );
    expect(() => auditMigrationsSinceV090(badDir, 1015)).toThrow(/1015/);

    const dupDir = makeTempDir("linger-mig-dup-");
    writeFileSync(
      path.join(dupDir, "01015_base.sql"),
      "-- +goose Up\nSELECT 1;\n-- +goose Down\nSELECT 1;\n",
    );
    writeFileSync(
      path.join(dupDir, "01016_a.sql"),
      "-- +goose Up\nSELECT 1;\n-- +goose Down\nSELECT 1;\n",
    );
    writeFileSync(
      path.join(dupDir, "01016_b.sql"),
      "-- +goose Up\nSELECT 1;\n-- +goose Down\nSELECT 1;\n",
    );
    expect(() => auditMigrationsSinceV090(dupDir, 1015)).toThrow(/Duplicate/);
  });

  it("verifies stable channel promotion policy dry-run holds before 72h soak, incomplete assets, and failed CI", () => {
    const sim = simulateStablePromotionPolicy({
      previousStable: "0.9.0",
      candidateVersion: "0.14.0",
    });
    expect(sim.ok).toBe(true);
    expect(sim.checks).toEqual({
      allRequiredAssetsPresent: true,
      holdsBeforeSoak: true,
      blocksIncompleteAssets: true,
      blocksFailedCi: true,
      promotesAfterSoak: true,
    });
    expect(sim.selections.soakedGreen.version).toBe("0.14.0");
    expect(sim.selections.preSoak.version).toBe("0.9.0");
  });

  it("blocks writing rehearsal reports inside live user directories", () => {
    const fakeHome = makeTempDir("linger-fake-home-");
    const liveDir = path.join(fakeHome, ".lingerx");
    mkdirSync(liveDir, { recursive: true });
    expect(() =>
      assertSafeOutputPath(path.join(liveDir, "report.json"), fakeHome, {}),
    ).toThrow(/Isolation violation/);

    const safeOut = path.join(makeTempDir("linger-safe-out-"), "report.json");
    expect(() => assertSafeOutputPath(safeOut, fakeHome, {})).not.toThrow();
  });

  it("runs CLI end-to-end in --dry-run-only mode and writes JSON + Markdown reports", () => {
    const fakeHome = makeTempDir("linger-rehearsal-home-");
    const outDir = makeTempDir("linger-rehearsal-cli-");
    const reportPath = path.join(outDir, "rehearsal.json");
    const mdPath = path.join(outDir, "rehearsal.md");
    const res = spawnSync(
      process.execPath,
      [
        cliPath,
        "--dry-run-only",
        "--target-version",
        "0.14.0",
        "--report",
        reportPath,
        "--markdown-out",
        mdPath,
      ],
      {
        cwd: repoRoot,
        env: { ...process.env, HOME: fakeHome },
        encoding: "utf8",
      },
    );
    expect(res.status, res.stderr).toBe(0);
    const report = JSON.parse(readFileSync(reportPath, "utf8")) as {
      ok: boolean;
      nonMutating: boolean;
      migrationAudit: { cutoffVersion: number; latestVersion: number };
      channelSimulation: { ok: boolean };
    };
    expect(report.ok).toBe(true);
    expect(report.nonMutating).toBe(true);
    expect(report.migrationAudit.cutoffVersion).toBe(1015);
    expect(report.migrationAudit.latestVersion).toBeGreaterThanOrEqual(1043);
    expect(report.channelSimulation.ok).toBe(true);

    const md = readFileSync(mdPath, "utf8");
    expect(md).toContain("0 tags created, 0 releases published");
    expect(md).toContain("01034_allow_dsh_local_runtime.sql");
    expect(md).toContain("01035_system_model_routes_temperature.sql");
    expect(renderRehearsalMarkdown(report)).toContain("PASS");
    expect(parseArgs(["--dry-run-only"]).dryRunOnly).toBe(true);
  });
});
