import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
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
  findPostgresBinDir,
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

function runCLI(args: string[], env: NodeJS.ProcessEnv = {}) {
  const home = makeTempDir("linger-rehearsal-home-");
  return spawnSync(process.execPath, [cliPath, ...args], {
    cwd: repoRoot,
    env: {
      HOME: home,
      USERPROFILE: home,
      TMPDIR: os.tmpdir(),
      TEMP: os.tmpdir(),
      TMP: os.tmpdir(),
      SystemRoot: process.env.SystemRoot,
      PATH: home,
      ...env,
    },
    encoding: "utf8",
    windowsHide: true,
  });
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

  it("distinguishes retained changes from a blocking Down across version gaps", () => {
    const dir = makeTempDir("linger-mig-down-");
    for (const [file, down] of [
      ["01015_base.sql", "SELECT 1;"],
      ["01035_block.sql", "DO $$ BEGIN RAISE EXCEPTION 'blocked'; END $$;"],
      ["01046_reverse.sql", "ALTER TABLE example DROP COLUMN flag;"],
      ["01047_retain.sql", "-- forward-only schema evolution\nSELECT 1;"],
    ] as const) {
      writeFileSync(
        path.join(dir, file),
        `-- +goose Up\nSELECT 1;\n-- +goose Down\n${down}\n`,
      );
    }
    const audit = auditMigrationsSinceV090(dir);
    expect(audit.forwardOnlyBarriers.map((m) => m.version)).toEqual([1035]);
    expect(audit.retainedOnDown.map((m) => m.version)).toEqual([1047]);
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

    const safeOut = path.join(
      makeTempDir("linger-rehearsal-out-"),
      "report.json",
    );
    expect(() => assertSafeOutputPath(safeOut, fakeHome, {})).not.toThrow();
  });

  it("allows only artifact roots and rejects state, Git and linked directories", () => {
    const home = makeTempDir("linger-rehearsal-home-");
    const state = path.join(home, "custom-state");
    const link = path.join(home, "alias");
    mkdirSync(state);
    symlinkSync(state, link, "junction");
    const env = { LINGER_HOME: state, APPDATA: home, LOCALAPPDATA: home };
    for (const dir of [
      makeTempDir("unrelated-"),
      state,
      link,
      path.join(home, ".GiT", "refs"),
      path.join(home, "LingerX"),
      path.join(home, "AppData", "Local", "linger"),
      String.raw`C:\Users\example\AppData\Roaming\LingerX`,
    ]) {
      expect(() =>
        assertSafeOutputPath(path.join(dir, "report.json"), home, env),
      ).toThrow(/Isolation violation/);
    }
    expect(() =>
      assertSafeOutputPath(path.join(state, "report.json"), home, {
        LINGER_HOME: link,
      }),
    ).toThrow(/Isolation violation/);
  });

  it("preflights both destinations without truncating an existing report", () => {
    const dir = makeTempDir("linger-rehearsal-output-");
    const existing = path.join(dir, "existing.md");
    const fresh = path.join(dir, "fresh.json");
    writeFileSync(existing, "synthetic", { flag: "wx" });
    for (const args of [
      ["--report", existing],
      ["--report", fresh, "--markdown-out", existing],
      ["--report", fresh, "--markdown-out", fresh],
      ["--report", fresh, "--markdown-out", path.join(fresh, "nested.md")],
      ["--markdown-out", path.join(dir, "state", "summary.md")],
    ]) {
      const result = runCLI(["--dry-run-only", ...args], {
        LINGER_HOME: path.join(dir, "state"),
      });
      expect(result.status).toBe(1);
      expect(result.stderr).toMatch(/Isolation violation|different files/);
      expect(readFileSync(existing, "utf8")).toBe("synthetic");
      expect(existsSync(fresh)).toBe(false);
      expect(existsSync(path.join(dir, "state"))).toBe(false);
    }
  });

  it("rejects option-like values and invalid versions before the database phase", () => {
    for (const args of [
      ["--report", "-h"],
      ["--markdown-out", "-"],
      ["--target-version", "--help"],
      ["--target-version", "0.14"],
      ["--target-version", "v0.14.0"],
      ["--target-version", "0.14.0-rc.1"],
    ]) {
      const result = runCLI(args);
      expect(result.status).toBe(2);
      expect(result.stderr).toContain("requires");
    }
  });

  it("keeps child output and spawn errors out of bounded failure diagnostics", () => {
    const secret = "synthetic".repeat(700);
    const stderr = `postgres://demo:${secret}@localhost/test`;
    for (const result of [
      { status: 7, stderr },
      { status: null, error: new Error(stderr) },
      { status: 0, stdout: '{"Time":' + secret },
    ]) {
      const { ok, outputTail } = databaseRehearsalResult(result);
      expect(ok).toBe(false);
      expect(outputTail).not.toContain("synthetic");
      expect(outputTail.length).toBeGreaterThan(0);
      expect(outputTail.length).toBeLessThanOrEqual(4000);
    }
    // PATH contains only a new empty directory, so this cannot start Go.
    const failed = runCLI([], {
      TEST_DATABASE_URL: "synthetic-unavailable",
      TEAMHUB_ALLOW_EXTERNAL_TEST_DATABASE: "1",
      TEAMHUB_TEST_RUN_TOKEN: "synthetic",
    });
    expect(failed.status).toBe(1);
    expect(failed.stderr).toContain("Could not run the database rehearsal");
    expect(failed.stderr).not.toContain("synthetic");
  });

  it("discovers the complete Windows PostgreSQL executable set", () => {
    const dir = makeTempDir("linger-rehearsal-bin-");
    const env = { LINGER_REHEARSAL_PG_BIN: dir, ProgramFiles: dir };
    for (const binary of ["initdb", "pg_ctl", "postgres", "psql"]) {
      writeFileSync(path.join(dir, binary + ".exe"), "");
    }
    expect(findPostgresBinDir("win32", env)).toBe("");
    writeFileSync(path.join(dir, "createdb.exe"), "");
    expect(findPostgresBinDir("win32", env)).toBe(dir);
  });

  it("runs CLI end-to-end in --dry-run-only mode and writes JSON + Markdown reports", () => {
    const outDir = makeTempDir("linger-rehearsal-cli-");
    const reportPath = path.join(outDir, "rehearsal.json");
    const mdPath = path.join(outDir, "rehearsal.md");
    const res = runCLI([
      "--dry-run-only",
      "--target-version",
      "0.14.0",
      "--report",
      reportPath,
      "--markdown-out",
      mdPath,
    ]);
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
    expect(md).toMatch(/Retained on Down.*01043_trust_exchange_origin\.sql/);
    expect(renderRehearsalMarkdown(report)).toContain("PASS");
    expect(parseArgs(["--dry-run-only"]).dryRunOnly).toBe(true);
  });
});
