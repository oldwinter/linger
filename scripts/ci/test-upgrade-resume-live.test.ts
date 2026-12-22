import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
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
  assertSafeReportPath,
  buildMinimalProbeEnv,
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

const waitUntil = async (
  predicate: () => boolean,
  timeoutMs: number,
  label: string,
): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  throw new Error(`Timed out waiting for ${label} after ${timeoutMs}ms`);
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
        "--teamhub-bin",
        "/tmp/teamhub",
        "--migrate-bin",
        "/tmp/migrate",
        "--account-bin",
        "/tmp/account",
      ]),
    ).toMatchObject({
      dryRun: true,
      requireAll: true,
      runtimes: ["codex", "antigravity"],
      timeoutMs: 45_000,
      reportPath: "/tmp/report.json",
      teamhubBin: "/tmp/teamhub",
      migrateBin: "/tmp/migrate",
      accountBin: "/tmp/account",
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

  it("hard-rejects --report paths targeting live user directories, symlinks, or XDG linger dirs", () => {
    const fakeHome = makeTempDir("linger-report-home-");
    const xdgData = makeTempDir("linger-report-xdg-data-");
    const xdgConfig = makeTempDir("linger-report-xdg-config-");
    const symlinkHost = makeTempDir("linger-report-symlink-");
    const lingerxDir = path.join(fakeHome, ".lingerx");
    mkdirSync(lingerxDir, { recursive: true });
    const symlinkToLingerX = path.join(symlinkHost, "sneaky-link");
    symlinkSync(lingerxDir, symlinkToLingerX);

    const env = {
      XDG_DATA_HOME: xdgData,
      XDG_CONFIG_HOME: xdgConfig,
    };

    const forbiddenTargets = [
      path.join(fakeHome, ".lingerx", "smoke-report.json"),
      path.join(fakeHome, ".linger", "nested", "report.json"),
      path.join(
        fakeHome,
        "Library",
        "Application Support",
        "LingerX",
        "report.json",
      ),
      path.join(xdgData, "lingerx", "report.json"),
      path.join(xdgConfig, "linger", "report.json"),
      path.join(symlinkToLingerX, "via-symlink.json"),
    ];

    for (const target of forbiddenTargets) {
      expect(
        () => assertSafeReportPath(target, fakeHome, env),
        `Expected forbidden report path to be rejected: ${target}`,
      ).toThrow(/Isolation violation/i);
    }

    // End-to-end CLI check: refuses to create parent dirs or write report inside forbidden dir.
    const appSupportTarget = path.join(
      fakeHome,
      "Library",
      "Application Support",
      "LingerX",
      "report.json",
    );
    const cliRes = spawnSync(
      process.execPath,
      [scriptPath, "--dry-run", "--report", appSupportTarget],
      {
        cwd: repoRoot,
        env: {
          ...process.env,
          HOME: fakeHome,
          XDG_DATA_HOME: xdgData,
          XDG_CONFIG_HOME: xdgConfig,
        },
        encoding: "utf8",
      },
    );
    expect(cliRes.status).not.toBe(0);
    expect(cliRes.stderr).toMatch(/Isolation violation/i);
    expect(existsSync(appSupportTarget)).toBe(false);
    expect(existsSync(path.dirname(appSupportTarget))).toBe(false);
  });

  it("redacts raw + realpath home, /private/var temp paths, JWTs, cloud/VCS/Slack keys, and auth headers", () => {
    const realHome = makeTempDir("linger-redact-real-home-");
    const linkParent = makeTempDir("linger-redact-link-parent-");
    const homeAlias = path.join(linkParent, "home-alias");
    symlinkSync(realHome, homeAlias);
    const canonicalHome = realpathSync(realHome);

    const fakeJwt = [
      "eyJ",
      "hbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.",
      "eyJzdWIiOiJ1c2VyMTIzNCJ9.",
      "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk",
    ].join("");
    const fakeGoogleKey = ["AI", "zaSyD-1234567890abcdefghijklmnopqrs"].join(
      "",
    );
    const fakeGhPat = ["gh", "p_1234567890abcdef1234567890abcdef1234"].join("");
    const fakeGhOauth = ["gh", "o_abcdef1234567890abcdef1234567890abcd"].join(
      "",
    );
    const fakeSlack = [
      "xo",
      "xb-123456789012-123456789012-abcdefghijklmnop",
    ].join("");

    const scrubbed = sanitizeReport(
      {
        homeAliasPath: `${homeAlias}/.lingerx/secret`,
        homeCanonicalPath: `${canonicalHome}/.codex/auth.json`,
        privateVarPath:
          "/private/var/folders/xx/123456/T/linger-upgrade-resume-live-abc/state",
        tmpPath: "/tmp/linger-live-123/state",
        tokens: [
          "Bearer th_run_abc.def123",
          "sr1.payload.sig",
          "sk-proj-live1234567890abcdef",
          fakeJwt,
          fakeGoogleKey,
          fakeGhPat,
          fakeGhOauth,
          fakeSlack,
        ].join(" "),
        headers:
          "Authorization: Bearer top-secret-bearer\nSet-Cookie: session_id=supersecretcookie; HttpOnly",
        kv: "postgres://teamhub:pgSecretPass99@127.0.0.1:5432/linger api_key=mySecretKey123 client_secret=superClientSec",
      },
      homeAlias,
      "/tmp/linger-live-123",
    ) as Record<string, string>;

    expect(scrubbed.homeAliasPath).toBe("<user-home>/.lingerx/secret");
    expect(scrubbed.homeCanonicalPath).toBe("<user-home>/.codex/auth.json");
    expect(scrubbed.privateVarPath).not.toContain("/private/var/folders/");
    expect(scrubbed.tmpPath).toBe("<isolated-tmp>/state");

    for (const secret of [
      "th_run_",
      "sr1.payload",
      "sk-proj-live",
      "eyJhbGci",
      "AIzaSyD",
      "ghp_1234",
      "gho_abcd",
      "xoxb-1234",
      "top-secret-bearer",
      "supersecretcookie",
      "pgSecretPass99",
      "mySecretKey123",
      "superClientSec",
    ]) {
      expect(JSON.stringify(scrubbed)).not.toContain(secret);
    }
  });

  it("tightens subprocess environment during --version probing and emits a sanitized dry-run JSON report", () => {
    const dir = makeTempDir("linger-live-dryrun-");
    const fakeAgy = path.join(dir, "fake-agy");
    const fakeCodex = path.join(dir, "fake-codex");
    const probeLeakFile = path.join(dir, "probe-env.txt");
    const reportFile = path.join(dir, "report.json");
    writeFileSync(
      fakeAgy,
      [
        "#!/bin/sh",
        `printf 'HOME=%s\\nOPENAI=%s\\nGEMINI=%s\\nLEAK=%s\\n' "$HOME" "$OPENAI_API_KEY" "$GEMINI_API_KEY" "$HOST_ONLY_SECRET" > ${JSON.stringify(probeLeakFile)}`,
        "echo 1.6.2",
        "",
      ].join("\n"),
    );
    writeFileSync(fakeCodex, "#!/bin/sh\necho codex-cli 0.179.0\n");
    chmodSync(fakeAgy, 0o755);
    chmodSync(fakeCodex, 0o755);

    const minimalEnv = buildMinimalProbeEnv("/tmp/probe-home", "/custom/bin");
    expect(minimalEnv.HOME).toBe("/tmp/probe-home");
    expect(minimalEnv.OPENAI_API_KEY).toBeUndefined();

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
          OPENAI_API_KEY: ["sk", "-test-1234567890123456"].join(""),
          GEMINI_API_KEY: ["AI", "zaSyTestKey12345678901234567890"].join(""),
          HOST_ONLY_SECRET: "do-not-leak-to-version-probe",
        },
        encoding: "utf8",
      },
    );
    expect(res.status, res.stderr).toBe(0);

    const probeEnvDump = readFileSync(probeLeakFile, "utf8");
    expect(probeEnvDump).not.toContain(dir);
    expect(probeEnvDump).not.toContain("sk-test-");
    expect(probeEnvDump).not.toContain("AIzaSyTestKey");
    expect(probeEnvDump).not.toContain("do-not-leak-to-version-probe");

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

  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    it(`cleans up staged credentials, temp directories, and child processes with zero residue on ${signal}`, async () => {
      const harnessRoot = makeTempDir(`linger-live-sig-${signal}-`);
      const fakeHome = path.join(harnessRoot, "fake-home");
      const isolatedTmp = path.join(harnessRoot, "isolated-tmp");
      const fakeBinDir = path.join(harnessRoot, "fake-bins");
      const fakeCliDir = path.join(fakeBinDir, "cli");
      mkdirSync(path.join(fakeHome, ".codex"), { recursive: true });
      mkdirSync(isolatedTmp, { recursive: true });
      mkdirSync(fakeCliDir, { recursive: true });

      // Stage a mock host credential file that live mode copies into its temp root.
      writeFileSync(
        path.join(fakeHome, ".codex", "auth.json"),
        JSON.stringify({ api_key: "sk-mock-signal-secret-1234567890" }),
        { mode: 0o600 },
      );

      const fakeCodex = path.join(fakeBinDir, "fake-codex");
      const fakeBin = path.join(fakeBinDir, "fake-bin");
      writeFileSync(fakeCodex, "#!/bin/sh\necho codex-cli 0.179.0\n");
      writeFileSync(fakeBin, "#!/bin/sh\nexit 0\n");
      writeFileSync(path.join(fakeCliDir, "teamhub.js"), "// stub\n");
      chmodSync(fakeCodex, 0o755);
      chmodSync(fakeBin, 0o755);

      const child = spawn(
        process.execPath,
        [
          scriptPath,
          "--runtimes",
          "codex",
          "--codex-bin",
          fakeCodex,
          "--daemon-bin",
          fakeBin,
          "--cli-dir",
          fakeCliDir,
          "--teamhub-bin",
          fakeBin,
          "--migrate-bin",
          fakeBin,
          "--account-bin",
          fakeBin,
        ],
        {
          cwd: repoRoot,
          env: {
            ...process.env,
            HOME: fakeHome,
            TMPDIR: isolatedTmp,
          },
          stdio: ["ignore", "pipe", "pipe"],
        },
      );

      const findStagedAuth = (): boolean => {
        for (const entry of readdirSync(isolatedTmp)) {
          if (!entry.startsWith("linger-upgrade-resume-live-")) continue;
          const staged = path.join(
            isolatedTmp,
            entry,
            "home",
            ".codex",
            "auth.json",
          );
          if (existsSync(staged)) return true;
        }
        return false;
      };

      const exitPromise = new Promise<{
        code: number | null;
        sig: NodeJS.Signals | null;
      }>((resolve) => {
        child.once("exit", (code, sig) => resolve({ code, sig }));
      });

      try {
        await waitUntil(
          findStagedAuth,
          15_000,
          `staged auth copy in ${isolatedTmp}`,
        );
        child.kill(signal);
        const result = await exitPromise;
        expect(result.code).toBe(signal === "SIGINT" ? 130 : 143);
        expect(readdirSync(isolatedTmp)).toEqual([]);
      } finally {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill("SIGKILL");
        }
      }
    }, 30_000);
  }
});
