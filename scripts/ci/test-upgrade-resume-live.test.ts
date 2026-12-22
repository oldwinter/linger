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
  assertNoSensitiveResidue,
  assertSafeReportPath,
  buildMinimalGoBuildEnv,
  buildMinimalLiveRunnerEnv,
  buildMinimalNodeBuildEnv,
  buildMinimalProbeEnv,
  parseLiveSmokeArgs,
  sanitizeReport,
  serializeSanitizedReport,
} from "./test-upgrade-resume-live.mjs";
import {
  validatePhase1LiveReply,
  validatePhase2LiveReply,
} from "../../apps/node-services/tests/agent/runner-gateway/upgrade-resume-live-validators.ts";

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

    const { report: scrubbed, json } = serializeSanitizedReport(
      {
        homeAliasPath: `${homeAlias}/.lingerx/secret`,
        homeCanonicalPath: `${canonicalHome}/.codex/auth.json`,
        privateVarPath:
          "/private/var/folders/xx/123456/T/linger-upgrade-resume-live-abc/state",
        tmpPath: "/tmp/linger-live-123/state",
        // Nested object with sensitive keys, deep arrays, and Error instance:
        nested: {
          [`${homeAlias}/key-${fakeGhPat}`]: [
            {
              err: new Error(
                `Failed at ${canonicalHome}/file with ${fakeSlack} and ${fakeJwt}`,
              ),
              deep: {
                [`token_${fakeGoogleKey}`]: `Bearer ${fakeJwt}`,
              },
            },
          ],
        },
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
    ) as { report: Record<string, unknown>; json: string };

    expect(scrubbed.homeAliasPath).toBe("<user-home>/.lingerx/secret");
    expect(scrubbed.homeCanonicalPath).toBe("<user-home>/.codex/auth.json");
    expect(scrubbed.privateVarPath).not.toContain("/private/var/folders/");
    expect(scrubbed.tmpPath).toBe("<isolated-tmp>/state");
    expect(json).not.toContain(homeAlias);
    expect(json).not.toContain(canonicalHome);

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
      expect(json).not.toContain(secret);
    }

    // Secondary post-serialization audit must catch unsanitized secrets/paths.
    expect(() =>
      assertNoSensitiveResidue(
        JSON.stringify({ leaked: fakeGhPat }),
        homeAlias,
        "/tmp/linger-live-123",
      ),
    ).toThrow(/Redaction audit failed/i);
    expect(() =>
      assertNoSensitiveResidue(
        JSON.stringify({ leaked: `${canonicalHome}/secret` }),
        homeAlias,
        "/tmp/linger-live-123",
      ),
    ).toThrow(/Redaction audit failed/i);
    // Keep sanitizeReport export verified directly as well.
    expect(sanitizeReport({ a: `${homeAlias}/x` }, homeAlias, "")).toEqual({
      a: "<user-home>/x",
    });
  });

  it("enforces strict per-role minimal environment whitelists across probe, build, and live runner", () => {
    const fakeEnv = {
      PATH: "/usr/bin:/bin",
      HOME: "/Users/host-user",
      GOPATH: "/tmp/gopath",
      GOMODCACHE: "/tmp/gomodcache",
      GOCACHE: "/tmp/gocache",
      OPENAI_API_KEY: ["sk", "-live-host-openai-1234567890"].join(""),
      GEMINI_API_KEY: ["AI", "zaSyHostGemini12345678901234567890"].join(""),
      AWS_SECRET_ACCESS_KEY: "super-aws-secret",
      GH_TOKEN: ["gh", "p_hostsecret12345678901234567890123456"].join(""),
      SLACK_TOKEN: ["xo", "xb-123456789012-123456789012-hostslacksecret"].join(
        "",
      ),
      CUSTOM_HOST_SECRET: "must-never-leak",
      HTTP_PROXY: "http://127.0.0.1:7890",
      LINGER_P0_PG_BIN: "/opt/homebrew/opt/postgresql@17/bin",
    };

    const probeEnv = buildMinimalProbeEnv("/tmp/probe-home", "/custom/bin");
    expect(probeEnv.HOME).toBe("/tmp/probe-home");
    expect(
      (probeEnv as Record<string, unknown>).OPENAI_API_KEY,
    ).toBeUndefined();
    expect(
      (probeEnv as Record<string, unknown>).AWS_SECRET_ACCESS_KEY,
    ).toBeUndefined();

    const goBuildEnv = buildMinimalGoBuildEnv("/tmp/go-build-tmp", fakeEnv);
    expect(goBuildEnv.TMPDIR).toBe("/tmp/go-build-tmp");
    expect(goBuildEnv.CGO_ENABLED).toBe("0");
    expect(goBuildEnv.GOPATH).toBe("/tmp/gopath");
    expect(goBuildEnv.OPENAI_API_KEY).toBeUndefined();
    expect(goBuildEnv.GEMINI_API_KEY).toBeUndefined();
    expect(goBuildEnv.AWS_SECRET_ACCESS_KEY).toBeUndefined();
    expect(goBuildEnv.GH_TOKEN).toBeUndefined();
    expect(goBuildEnv.SLACK_TOKEN).toBeUndefined();
    expect(goBuildEnv.CUSTOM_HOST_SECRET).toBeUndefined();

    const nodeBuildEnv = buildMinimalNodeBuildEnv("/tmp/node-tmp", fakeEnv);
    expect(nodeBuildEnv.TMPDIR).toBe("/tmp/node-tmp");
    expect(nodeBuildEnv.OPENAI_API_KEY).toBeUndefined();
    expect(nodeBuildEnv.AWS_SECRET_ACCESS_KEY).toBeUndefined();
    expect(nodeBuildEnv.GH_TOKEN).toBeUndefined();
    expect(nodeBuildEnv.CUSTOM_HOST_SECRET).toBeUndefined();

    const codexOnlyRunnerEnv = buildMinimalLiveRunnerEnv({
      isolatedHome: "/tmp/iso-home",
      tmpRoot: "/tmp/iso-root",
      binaries: {
        daemonBin: "/tmp/b/daemon",
        cliDir: "/tmp/b/cli",
        teamhubBin: "/tmp/b/teamhub",
        migrateBin: "/tmp/b/migrate",
        accountBin: "/tmp/b/account",
      },
      eligibleRuntimes: ["codex"],
      baseEnv: fakeEnv,
    });
    expect(codexOnlyRunnerEnv.HOME).toBe("/tmp/iso-home");
    expect(codexOnlyRunnerEnv.TMPDIR).toBe("/tmp/iso-root");
    expect(codexOnlyRunnerEnv.OPENAI_API_KEY).toBe(fakeEnv.OPENAI_API_KEY);
    expect(codexOnlyRunnerEnv.GEMINI_API_KEY).toBeUndefined();
    expect(codexOnlyRunnerEnv.AWS_SECRET_ACCESS_KEY).toBeUndefined();
    expect(codexOnlyRunnerEnv.GH_TOKEN).toBeUndefined();
    expect(codexOnlyRunnerEnv.SLACK_TOKEN).toBeUndefined();
    expect(codexOnlyRunnerEnv.CUSTOM_HOST_SECRET).toBeUndefined();
    expect(codexOnlyRunnerEnv.LINGER_P0_PG_BIN).toBe(fakeEnv.LINGER_P0_PG_BIN);
  });

  it("enforces exact single-line anchored Layer B reply templates and rejects out-of-order or BAD responses (P1-3)", () => {
    const phase1Token = "LIVE_P1_AA11BB22CC";
    const phase2AckToken = "LIVE_P2_DD33EE44FF";
    const legacyFileToken = "LEGACY_FILE_9988776655";

    expect(
      validatePhase1LiveReply(`PHASE1_OK ${phase1Token}`, { phase1Token }),
    ).toEqual({ ok: true, tokenVerified: true });
    expect(
      validatePhase1LiveReply(`  PHASE1_OK ${phase1Token}\n`, { phase1Token }),
    ).toEqual({ ok: true, tokenVerified: true });

    for (const badPhase1 of [
      "",
      `BAD PHASE1_OK ${phase1Token}`,
      `PHASE1_OK ${phase1Token} BAD`,
      `Sure! PHASE1_OK ${phase1Token}`,
      `PHASE1_OK ${phase1Token}\nextra line`,
      `PHASE1_OK ${phase1Token} ${phase1Token}`,
      "PHASE1_OK WRONG_TOKEN",
    ]) {
      const res = validatePhase1LiveReply(badPhase1, { phase1Token });
      expect(
        res.ok,
        `expected Phase 1 reject for ${JSON.stringify(badPhase1)}`,
      ).toBe(false);
      expect(res.tokenVerified).toBe(false);
    }

    expect(
      validatePhase2LiveReply(
        `PHASE2_OK ${phase2AckToken} ${phase1Token} ${legacyFileToken}`,
        { phase2AckToken, phase1Token, legacyFileToken },
      ),
    ).toEqual({
      ok: true,
      ackVerified: true,
      memoryVerified: true,
      legacyFileVerified: true,
    });

    // Negative regressions: out-of-order, BAD prefix/suffix, prose wrapping,
    // missing tokens, duplicates, and multiline replies MUST fail ALL checks!
    const badPhase2Replies = [
      // Exact Codex Round 2 repro: out-of-order + BAD
      `BAD ${legacyFileToken} ${phase1Token} ${phase2AckToken}`,
      `BAD PHASE2_OK ${phase2AckToken} ${phase1Token} ${legacyFileToken}`,
      `PHASE2_OK ${phase2AckToken} ${phase1Token} ${legacyFileToken} BAD`,
      // Out-of-order tokens
      `PHASE2_OK ${phase2AckToken} ${legacyFileToken} ${phase1Token}`,
      `PHASE2_OK ${phase1Token} ${phase2AckToken} ${legacyFileToken}`,
      `PHASE2_OK ${legacyFileToken} ${phase1Token} ${phase2AckToken}`,
      // Freeform prose wrapping tokens
      `Here you go: PHASE2_OK ${phase2AckToken} ${phase1Token} ${legacyFileToken}`,
      `PHASE2_OK ${phase2AckToken} ${phase1Token} ${legacyFileToken} (done)`,
      // Missing a token
      `PHASE2_OK ${phase2AckToken} ${phase1Token}`,
      `PHASE2_OK ${phase2AckToken} ${legacyFileToken}`,
      // Duplicate token
      `PHASE2_OK ${phase2AckToken} ${phase1Token} ${legacyFileToken} ${phase1Token}`,
      // Multiline
      `PHASE2_OK ${phase2AckToken}\n${phase1Token} ${legacyFileToken}`,
      // Error/refusal
      `CONTEXT_VIEW_FAILED ${phase2AckToken} ${phase1Token} ${legacyFileToken}`,
      `I cannot access ${phase2AckToken} ${phase1Token} ${legacyFileToken}`,
    ];

    for (const bad of badPhase2Replies) {
      const res = validatePhase2LiveReply(bad, {
        phase2AckToken,
        phase1Token,
        legacyFileToken,
      });
      expect(res.ok, `expected Phase 2 reject for ${JSON.stringify(bad)}`).toBe(
        false,
      );
      expect(res.ackVerified).toBe(false);
      expect(res.memoryVerified).toBe(false);
      expect(res.legacyFileVerified).toBe(false);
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

    it(`leaves zero orphan postgres process and zero pg.password residue when interrupted with ${signal} during PG startup window (P1-4)`, async () => {
      // Detect local PostgreSQL binaries; skip cleanly only if host has no initdb/pg_ctl.
      const pgCandidates = [
        process.env.LINGER_P0_PG_BIN?.trim(),
        process.env.E2E_REAL_PG_BIN?.trim(),
        "/opt/homebrew/opt/postgresql@17/bin",
        "/opt/homebrew/opt/postgresql@16/bin",
        "/opt/homebrew/bin",
        "/usr/local/opt/postgresql@17/bin",
        "/usr/local/bin",
        "/usr/lib/postgresql/17/bin",
        "/usr/lib/postgresql/16/bin",
      ].filter((item): item is string => Boolean(item));
      const pgBin = pgCandidates.find(
        (dir) =>
          existsSync(path.join(dir, "initdb")) &&
          existsSync(path.join(dir, "pg_ctl")) &&
          existsSync(path.join(dir, "postgres")),
      );
      if (!pgBin) {
        return;
      }

      const harnessRoot = makeTempDir(`linger-live-pg-sig-${signal}-`);
      const fakeHome = path.join(harnessRoot, "fake-home");
      const isolatedTmp = path.join(harnessRoot, "isolated-tmp");
      const fakeBinDir = path.join(isolatedTmp, "prebuilt-fixtures");
      const fakeCliDir = path.join(fakeBinDir, "cli");
      mkdirSync(path.join(fakeHome, ".codex"), { recursive: true });
      mkdirSync(isolatedTmp, { recursive: true });
      mkdirSync(fakeCliDir, { recursive: true });

      writeFileSync(
        path.join(fakeHome, ".codex", "auth.json"),
        JSON.stringify({ api_key: ["sk", "-mock-pg-sig-1234567890"].join("") }),
        { mode: 0o600 },
      );

      const fakeCodex = path.join(fakeBinDir, "fake-codex");
      const fakeDaemon = path.join(fakeBinDir, "fake-daemon");
      const fakeTeamhub = path.join(fakeBinDir, "fake-teamhub");
      const fakeAccount = path.join(fakeBinDir, "fake-account");
      // Slow fake migrate holds RealPostgresCluster.start() open AFTER
      // pg.password + initdb + pg_ctl start (postgres running!), BEFORE ready!
      const slowMigrate = path.join(fakeBinDir, "slow-migrate");
      const migrateStartedFlag = path.join(harnessRoot, "migrate-started.flag");
      writeFileSync(fakeCodex, "#!/bin/sh\necho codex-cli 0.179.0\n");
      writeFileSync(fakeDaemon, "#!/bin/sh\nexit 0\n");
      writeFileSync(fakeTeamhub, "#!/bin/sh\nexit 0\n");
      writeFileSync(fakeAccount, "#!/bin/sh\nexit 0\n");
      writeFileSync(
        slowMigrate,
        `#!/bin/sh\ntouch ${JSON.stringify(migrateStartedFlag)}\nsleep 60\n`,
      );
      writeFileSync(path.join(fakeCliDir, "teamhub.js"), "// stub\n");
      for (const bin of [
        fakeCodex,
        fakeDaemon,
        fakeTeamhub,
        fakeAccount,
        slowMigrate,
      ]) {
        chmodSync(bin, 0o755);
      }

      const child = spawn(
        process.execPath,
        [
          scriptPath,
          "--runtimes",
          "codex",
          "--codex-bin",
          fakeCodex,
          "--daemon-bin",
          fakeDaemon,
          "--cli-dir",
          fakeCliDir,
          "--teamhub-bin",
          fakeTeamhub,
          "--migrate-bin",
          slowMigrate,
          "--account-bin",
          fakeAccount,
        ],
        {
          cwd: repoRoot,
          env: {
            ...process.env,
            HOME: fakeHome,
            TMPDIR: isolatedTmp,
            LINGER_P0_PG_BIN: pgBin,
            LINGER_P0_POSTGRES_ADMIN_URL: "",
          },
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      let childStdout = "";
      let childStderr = "";
      child.stdout?.on("data", (chunk: Buffer) => {
        childStdout += chunk.toString("utf8");
      });
      child.stderr?.on("data", (chunk: Buffer) => {
        childStderr += chunk.toString("utf8");
      });

      const findFileRecursively = (
        root: string,
        filename: string,
      ): string | null => {
        if (!existsSync(root)) return null;
        const entries = readdirSync(root, { withFileTypes: true });
        for (const entry of entries) {
          if (entry.isSymbolicLink()) continue;
          const full = path.join(root, entry.name);
          if (entry.isDirectory()) {
            const hit = findFileRecursively(full, filename);
            if (hit) return hit;
          } else if (entry.isFile() && entry.name === filename) {
            return full;
          }
        }
        return null;
      };

      const isPidAlive = (pid: number): boolean => {
        try {
          process.kill(pid, 0);
          return true;
        } catch {
          return false;
        }
      };

      const exitPromise = new Promise<{
        code: number | null;
        sig: NodeJS.Signals | null;
      }>((resolve) => {
        child.once("exit", (code, sig) => resolve({ code, sig }));
      });

      let postmasterPid = 0;
      try {
        // Wait until PostgreSQL is live (postmaster.pid + pg.password exist)
        // AND RealPostgresCluster.start() is still inside its startup/migrate
        // window (NOT ready yet!).
        await waitUntil(
          () => {
            if (child.exitCode !== null) {
              throw new Error(
                `Child exited early (${String(child.exitCode)}): stdout=${childStdout} stderr=${childStderr}`,
              );
            }
            return (
              existsSync(migrateStartedFlag) &&
              Boolean(findFileRecursively(isolatedTmp, "postmaster.pid")) &&
              Boolean(findFileRecursively(isolatedTmp, "pg.password"))
            );
          },
          40_000,
          `PG startup window (postmaster.pid + pg.password) in ${isolatedTmp}`,
        );

        const pidFile = findFileRecursively(isolatedTmp, "postmaster.pid")!;
        const parsedPid = Number.parseInt(
          readFileSync(pidFile, "utf8").split(/\r?\n/)[0]?.trim() ?? "",
          10,
        );
        expect(parsedPid).toBeGreaterThan(1);
        expect(isPidAlive(parsedPid)).toBe(true);
        postmasterPid = parsedPid;

        // Interrupt during PG startup window BEFORE cluster becomes ready!
        child.kill(signal);
        const result = await exitPromise;
        expect(result.code).toBe(signal === "SIGINT" ? 130 : 143);

        // Strictly assert: 0 orphan postgres process AND 0 pg.password / temp dir residue!
        expect(isPidAlive(postmasterPid)).toBe(false);
        expect(findFileRecursively(isolatedTmp, "pg.password")).toBeNull();
        expect(findFileRecursively(isolatedTmp, "postmaster.pid")).toBeNull();
        expect(
          readdirSync(isolatedTmp).filter((e) => e !== "prebuilt-fixtures"),
        ).toEqual([]);
      } finally {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill("SIGKILL");
        }
        if (postmasterPid > 1 && isPidAlive(postmasterPid)) {
          try {
            process.kill(postmasterPid, "SIGKILL");
          } catch {
            // Already dead.
          }
        }
      }
    }, 60_000);
  }
});
