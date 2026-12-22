import { spawnSync } from "node:child_process";
import {
  chmodSync,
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
  assertIsolatedPath,
  parseLiveSmokeArgs,
  sanitizeReport,
} from "./test-upgrade-resume-live.mjs";

const repoRoot = fileURLToPath(new URL("../..", import.meta.url));
const scriptPath = path.join(
  repoRoot,
  "scripts/ci/test-upgrade-resume-live.mjs",
);
const tempDirs: string[] = [];

const makeTempDir = (prefix: string): string => {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
};

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("Layer B: test-upgrade-resume-live.mjs", () => {
  it("parses valid CLI flags and rejects invalid options", () => {
    expect(
      parseLiveSmokeArgs([
        "--",
        "--dry-run",
        "--require-all",
        "--runtimes",
        "codex,antigravity",
        "--timeout-ms",
        "45000",
        "--report",
        "/tmp/report.json",
      ]),
    ).toMatchObject({
      dryRun: true,
      requireAll: true,
      runtimes: ["codex", "antigravity"],
      timeoutMs: 45_000,
      reportPath: "/tmp/report.json",
    });

    expect(() => parseLiveSmokeArgs(["--runtimes", "unknown"])).toThrow(
      /Unsupported runtime/i,
    );
    expect(() => parseLiveSmokeArgs(["--timeout-ms", "100"])).toThrow(
      /timeout-ms/i,
    );
    expect(() => parseLiveSmokeArgs(["--bogus"])).toThrow(/Unknown option/i);
  });

  it("enforces strict temp-root isolation and rejects live user directories", () => {
    const tmpRoot = makeTempDir("linger-live-isolation-");
    const homeDir = makeTempDir("linger-fake-home-");
    const aliasParent = makeTempDir("linger-live-alias-");
    const tmpAlias = path.join(aliasParent, "tmp-link");
    symlinkSync(tmpRoot, tmpAlias);
    expect(() =>
      assertIsolatedPath(path.join(tmpRoot, "state"), tmpRoot, homeDir),
    ).not.toThrow();
    expect(() =>
      assertIsolatedPath(
        path.join(tmpAlias, "nested-uncreated", "home"),
        tmpRoot,
        homeDir,
      ),
    ).not.toThrow();
    expect(() =>
      assertIsolatedPath(path.join(homeDir, ".lingerx"), tmpRoot, homeDir),
    ).toThrow(/Isolation violation/);
    expect(() =>
      assertIsolatedPath(
        path.join(homeDir, "Library", "Application Support", "LingerX"),
        tmpRoot,
        homeDir,
      ),
    ).toThrow(/Isolation violation/);
  });

  it("redacts tokens, keys, user home paths, and temp paths in reports", () => {
    const scrubbed = sanitizeReport(
      {
        homePath: "/Users/alice/.lingerx/secret",
        tmpPath: "/tmp/linger-live-123/state",
        token:
          "Bearer th_run_abc.def123 and sr1.payload.sig and sk-live1234567890",
      },
      "/Users/alice",
      "/tmp/linger-live-123",
    ) as Record<string, string>;

    expect(scrubbed.homePath).toBe("<user-home>/.lingerx/secret");
    expect(scrubbed.tmpPath).toBe("<isolated-tmp>/state");
    expect(scrubbed.token).not.toContain("th_run_");
    expect(scrubbed.token).not.toContain("sr1.payload");
    expect(scrubbed.token).not.toContain("sk-live");
  });

  it("runs --dry-run end-to-end with isolated fake binaries and emits a sanitized JSON report", () => {
    const dir = makeTempDir("linger-live-dryrun-");
    const fakeAgy = path.join(dir, "fake-agy");
    const fakeCodex = path.join(dir, "fake-codex");
    const reportFile = path.join(dir, "report.json");
    writeFileSync(fakeAgy, "#!/bin/sh\necho 1.6.2\n");
    writeFileSync(fakeCodex, "#!/bin/sh\necho codex-cli 0.179.0\n");
    chmodSync(fakeAgy, 0o755);
    chmodSync(fakeCodex, 0o755);

    const res = spawnSync(
      process.execPath,
      [
        scriptPath,
        "--dry-run",
        "--agy-bin",
        fakeAgy,
        "--codex-bin",
        fakeCodex,
        "--report",
        reportFile,
      ],
      {
        cwd: repoRoot,
        env: {
          ...process.env,
          HOME: dir,
          OPENAI_API_KEY: "sk-test-1234567890123456",
          GEMINI_API_KEY: "gemini-test-key",
        },
        encoding: "utf8",
      },
    );
    expect(res.status, res.stderr).toBe(0);
    const parsed = JSON.parse(readFileSync(reportFile, "utf8")) as {
      mode: string;
      ok: boolean;
      isolated_state_verified: boolean;
      live_user_dirs_untouched: boolean;
      runtimes: Record<string, { version: string; eligible_for_live: boolean }>;
    };
    expect(parsed.mode).toBe("dry_run");
    expect(parsed.ok).toBe(true);
    expect(parsed.isolated_state_verified).toBe(true);
    expect(parsed.live_user_dirs_untouched).toBe(true);
    expect(parsed.runtimes.antigravity).toMatchObject({
      version: "1.6.2",
      eligible_for_live: true,
    });
    expect(parsed.runtimes.codex).toMatchObject({
      version: "codex-cli 0.179.0",
      eligible_for_live: true,
    });
  });
});
