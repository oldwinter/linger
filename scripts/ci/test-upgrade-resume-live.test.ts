import { execFileSync, spawn, spawnSync } from "node:child_process";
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
  isSensitiveObjectKey,
  liveTempPrefix,
  parseLiveSmokeArgs,
  sanitizeReport,
  sanitizeText,
  serializeSanitizedReport,
  stageReadOnlyAuthCopies,
} from "./test-upgrade-resume-live.mjs";
import {
  buildLiveDaemonEnv,
  selectRoomRepliesByActor,
  validatePhase1LiveReplies,
  validatePhase1LiveReply,
  validatePhase2LiveReplies,
  validatePhase2LiveReply,
} from "../../apps/node-services/tests/agent/runner-gateway/upgrade-resume-live-validators.ts";

const repoRoot = fileURLToPath(new URL("../..", import.meta.url));
const scriptPath = path.join(
  repoRoot,
  "scripts/ci/test-upgrade-resume-live.mjs",
);
const tempDirs: string[] = [];

const makeTempDir = (prefix: string, parent = os.tmpdir()): string => {
  const dir = mkdtempSync(path.join(parent, prefix));
  tempDirs.push(dir);
  return dir;
};

const shortTempRoot = (): string => {
  // macOS sandboxes may allow the user's private temp directory only.
  if (process.platform !== "darwin") return "/tmp";
  const dir = execFileSync("/usr/bin/getconf", ["DARWIN_USER_TEMP_DIR"], {
    encoding: "utf8",
  });
  return realpathSync(dir.trim());
};

const signalTempParent = (
  parent: string,
  platform: NodeJS.Platform,
  uid: number,
  fallback = shortTempRoot,
): string => {
  if (platform === "win32") return parent;
  // Both fixture prefixes have the same length. Reserve six random bytes
  // per mkdtemp, the largest PID and the terminating NUL in sun_path.
  const pid = platform === "darwin" ? "99999" : "4194304";
  const socket = `p-XXXXXX/t/${liveTempPrefix(platform)}XXXXXX/tsx-${uid}/${pid}.pipe`;
  const capacity = platform === "linux" ? 108 : 104;
  const fits = (dir: string) =>
    path.posix.isAbsolute(dir) &&
    Buffer.byteLength(path.posix.join(dir, socket)) < capacity;
  if (fits(parent)) return parent;
  const shorter = fallback();
  if (!fits(shorter)) throw new Error("No temp root fits the tsx socket");
  return shorter;
};

const makeSignalFixture = (
  kind: "auth" | "pg",
  signal: NodeJS.Signals,
  baseEnv = process.env,
) => {
  const windows = process.platform === "win32";
  const parent = signalTempParent(
    os.tmpdir(),
    process.platform,
    process.geteuid?.() ?? 0,
  );
  const prefix = windows
    ? `linger-live-${kind === "pg" ? "pg-" : ""}sig-${signal}-`
    : kind === "pg"
      ? "p-"
      : "a-";
  const harnessRoot = makeTempDir(prefix, parent);
  const fakeHome = path.join(harnessRoot, "fake-home");
  const isolatedTmp = path.join(harnessRoot, windows ? "isolated-tmp" : "t");
  const fakeBinDir =
    kind === "pg"
      ? path.join(isolatedTmp, "prebuilt-fixtures")
      : path.join(harnessRoot, "fake-bins");
  const fakeCliDir = path.join(fakeBinDir, "cli");
  mkdirSync(path.join(fakeHome, ".codex"), { recursive: true });
  mkdirSync(isolatedTmp, { recursive: true });
  mkdirSync(fakeCliDir, { recursive: true });
  // The live runner nests TMPDIR again. Trust only this fixture's binaries,
  // even when the parent process points RUNNER_TEMP at a different tree.
  const env = {
    ...baseEnv,
    HOME: fakeHome,
    TMPDIR: isolatedTmp,
    ...(windows ? {} : { RUNNER_TEMP: fakeBinDir }),
  };
  return { harnessRoot, fakeHome, isolatedTmp, fakeBinDir, fakeCliDir, env };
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
    expect(cliRes.stderr).not.toContain(fakeHome);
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
        privateVarPath: `/private/var/folders/xx/123456/T/${liveTempPrefix()}abc/state`,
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

    // Round 3 P1-5: deeply nested sensitive object keys, stringified JSON,
    // Error stacks carrying JSON passwords, and env-var assignments MUST all be
    // redacted cleanly AND caught by the secondary post-serialization audit.
    const errWithJsonPass = new Error(
      'Auth failure: {"password":"errJsonPassword99","access_token":"opaqueErrAccessTok"} OPENAI_API_KEY=plain_env_openai_val',
    );
    const { report: deepScrubbed, json: deepJson } = serializeSanitizedReport(
      {
        phase1_token_verified: true,
        phase2_ack_token_verified: true,
        auth_source_present: true,
        nestedAuth: {
          refresh_token: "opaque-refresh-token-value-123",
          client_secret: "opaque-client-secret-456",
          private_key: "opaque-private-key-789",
          Authorization: "Bearer opaque-auth-val",
          cookie: "sid=opaque-cookie-val",
        },
        stringifiedJson: JSON.stringify({
          access_token: "opaque-stringified-access-tok",
          refresh_token: "opaque-stringified-refresh-tok",
          password: "opaque-stringified-password",
        }),
        escapedStderr:
          'daemon stderr: {\\"password\\":\\"escapedStackPass77\\",\\"api_key\\":\\"escapedApiKey88\\"}',
        envLines:
          "OPENAI_API_KEY=rawOpenAiKey123 GEMINI_API_KEY='rawGeminiKey456' LINGER_GATEWAY_TOKEN=rawLingerTok789",
        // Round 4 P1-5: double-quoted env assignments + stringified JSON OPENAI_API_KEY in runner_stderr_tail.
        quotedEnvAssignments:
          'OPENAI_API_KEY="doubleQuotedOpenAiSecret" GEMINI_API_KEY="doubleQuotedGeminiSecret" ANTHROPIC_API_KEY=\'singleQuotedAnthropicSecret\' OPENAI_API_KEY=bareOpenAiSecret',
        runner_stderr_tail:
          'child failed with env {"OPENAI_API_KEY":"stderrJsonOpenAiVal","GEMINI_API_KEY":"stderrJsonGeminiVal","ANTHROPIC_API_KEY":"stderrJsonAnthropicVal"} and OPENAI_API_KEY="stderrDoubleQuotedOpenAi"',
        thrown: errWithJsonPass,
      },
      homeAlias,
      "/tmp/linger-live-123",
    ) as {
      report: {
        phase1_token_verified: boolean;
        phase2_ack_token_verified: boolean;
        auth_source_present: boolean;
        nestedAuth: Record<string, unknown>;
      };
      json: string;
    };

    // Safe telemetry boolean keys must stay intact while sensitive keys redact.
    expect(isSensitiveObjectKey("phase1_token_verified")).toBe(false);
    expect(isSensitiveObjectKey("auth_source_present")).toBe(false);
    expect(isSensitiveObjectKey("refresh_token")).toBe(true);
    expect(isSensitiveObjectKey("clientSecret")).toBe(true);
    expect(deepScrubbed.phase1_token_verified).toBe(true);
    expect(deepScrubbed.phase2_ack_token_verified).toBe(true);
    expect(deepScrubbed.auth_source_present).toBe(true);
    expect(deepScrubbed.nestedAuth).toEqual({
      refresh_token: "<redacted>",
      client_secret: "<redacted>",
      private_key: "<redacted>",
      Authorization: "<redacted>",
      cookie: "<redacted>",
    });

    for (const leakedValue of [
      "opaque-refresh-token-value-123",
      "opaque-client-secret-456",
      "opaque-private-key-789",
      "opaque-auth-val",
      "opaque-cookie-val",
      "opaque-stringified-access-tok",
      "opaque-stringified-refresh-tok",
      "opaque-stringified-password",
      "escapedStackPass77",
      "escapedApiKey88",
      "errJsonPassword99",
      "opaqueErrAccessTok",
      "plain_env_openai_val",
      "rawOpenAiKey123",
      "rawGeminiKey456",
      "rawLingerTok789",
      "doubleQuotedOpenAiSecret",
      "doubleQuotedGeminiSecret",
      "singleQuotedAnthropicSecret",
      "bareOpenAiSecret",
      "stderrJsonOpenAiVal",
      "stderrJsonGeminiVal",
      "stderrJsonAnthropicVal",
      "stderrDoubleQuotedOpenAi",
    ]) {
      expect(deepJson).not.toContain(leakedValue);
    }

    // Verify sanitizeText + serializeSanitizedReport handle double-quoted,
    // single-quoted, and bare env assignments WITHOUT false-positive rejection.
    expect(
      sanitizeText(
        "OPENAI_API_KEY=\"secretDouble\" GEMINI_API_KEY='secretSingle' ANTHROPIC_API_KEY=secretBare",
        homeAlias,
        "",
      ),
    ).toBe(
      "OPENAI_API_KEY=\"<redacted>\" GEMINI_API_KEY='<redacted>' ANTHROPIC_API_KEY=<redacted>",
    );
    expect(() =>
      serializeSanitizedReport(
        {
          runner_stderr_tail:
            'OPENAI_API_KEY="secretDouble" GEMINI_API_KEY=\'secretSingle\' OPENAI_API_KEY=secretBare {"OPENAI_API_KEY":"jsonSecret"}',
        },
        homeAlias,
        "/tmp/linger-live-123",
      ),
    ).not.toThrow();

    // Verify sanitizeText directly scrubs stringified JSON and env assignments.
    expect(
      sanitizeText(
        '{"access_token":"rawAcc","OPENAI_API_KEY":"rawJsonOpenAi"} OPENAI_API_KEY=rawKey',
        homeAlias,
        "",
      ),
    ).toBe(
      '{"access_token":"<redacted>","OPENAI_API_KEY":"<redacted>"} OPENAI_API_KEY=<redacted>',
    );

    // Secondary scan MUST catch EVERY unredacted form if it bypassed sanitizeReport.
    for (const rawUnsanitizedPayload of [
      JSON.stringify({ nested: { refresh_token: "raw-refresh-123" } }),
      JSON.stringify({ raw: '{"access_token":"raw-stringified-access"}' }),
      JSON.stringify({
        runner_stderr_tail: '{"OPENAI_API_KEY":"raw-stderr-json-openai"}',
      }),
      JSON.stringify({
        runner_stderr_tail: '{"GEMINI_API_KEY":"raw-stderr-json-gemini"}',
      }),
      JSON.stringify({
        err: { stack: 'Error: {"password":"raw-stack-password"}\n at foo' },
      }),
      JSON.stringify({ stderr: "OPENAI_API_KEY=raw-openai-env-value" }),
      JSON.stringify({ stderr: 'OPENAI_API_KEY="raw-double-quoted-openai"' }),
      JSON.stringify({ stderr: "OPENAI_API_KEY='raw-single-quoted-openai'" }),
      JSON.stringify({ stderr: "GEMINI_API_KEY=raw-gemini-env-value" }),
      JSON.stringify({ stderr: "Authorization: Bearer raw-header-tok" }),
      JSON.stringify({ stderr: "api_key=raw-generic-api-key" }),
    ]) {
      expect(
        () =>
          assertNoSensitiveResidue(
            rawUnsanitizedPayload,
            homeAlias,
            "/tmp/linger-live-123",
          ),
        `Expected secondary scan to reject ${rawUnsanitizedPayload}`,
      ).toThrow(/Redaction audit failed/i);
    }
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

    // Round 3 P1-5: per-runtime daemon env MUST isolate OPENAI_API_KEY vs GEMINI_API_KEY
    // even when both keys are present in the live runner process env.
    const codexDaemonEnv = buildLiveDaemonEnv({
      runtimeType: "codex",
      executablePath: "/usr/local/bin/codex",
      isolatedHome: "/tmp/iso-home/codex",
      runDir: "/tmp/iso-run/live-codex",
      baseEnv: fakeEnv,
    });
    expect(codexDaemonEnv.HOME).toBe("/tmp/iso-home/codex");
    expect(codexDaemonEnv.OPENAI_API_KEY).toBe(fakeEnv.OPENAI_API_KEY);
    expect(codexDaemonEnv.GEMINI_API_KEY).toBeUndefined();
    expect(codexDaemonEnv.AGY_CLI_DISABLE_AUTO_UPDATE).toBeUndefined();
    expect(codexDaemonEnv.AWS_SECRET_ACCESS_KEY).toBeUndefined();
    expect(codexDaemonEnv.GH_TOKEN).toBeUndefined();

    const agyDaemonEnv = buildLiveDaemonEnv({
      runtimeType: "antigravity",
      executablePath: "/usr/local/bin/agy",
      isolatedHome: "/tmp/iso-home/antigravity",
      runDir: "/tmp/iso-run/live-antigravity",
      baseEnv: fakeEnv,
    });
    expect(agyDaemonEnv.HOME).toBe("/tmp/iso-home/antigravity");
    expect(agyDaemonEnv.GEMINI_API_KEY).toBe(fakeEnv.GEMINI_API_KEY);
    expect(agyDaemonEnv.AGY_CLI_DISABLE_AUTO_UPDATE).toBe("1");
    expect(agyDaemonEnv.OPENAI_API_KEY).toBeUndefined();
    expect(agyDaemonEnv.AWS_SECRET_ACCESS_KEY).toBeUndefined();
    expect(agyDaemonEnv.GH_TOKEN).toBeUndefined();
  });

  it("isolates staged host credentials strictly to selected runtimes (P1-5)", () => {
    const hostHome = makeTempDir("linger-cred-host-");
    const tmpRoot = makeTempDir("linger-cred-iso-");
    const codexOnlyHome = path.join(tmpRoot, "home-codex-only");
    const agyOnlyHome = path.join(tmpRoot, "home-agy-only");
    mkdirSync(path.join(hostHome, ".codex"), { recursive: true });
    mkdirSync(path.join(hostHome, ".gemini", "antigravity-cli"), {
      recursive: true,
    });
    mkdirSync(codexOnlyHome, { recursive: true });
    mkdirSync(agyOnlyHome, { recursive: true });

    const hostCodexAuth = path.join(hostHome, ".codex", "auth.json");
    const hostAgyToken = path.join(
      hostHome,
      ".gemini",
      "antigravity-cli",
      "antigravity-oauth-token",
    );
    writeFileSync(
      hostCodexAuth,
      JSON.stringify({ api_key: "mock-codex-only-key" }),
      { mode: 0o600 },
    );
    writeFileSync(
      hostAgyToken,
      JSON.stringify({ refresh_token: "mock-agy-only-refresh" }),
      { mode: 0o600 },
    );

    const hostAuth = {
      codex: { authPresent: true, authFile: hostCodexAuth },
      antigravity: {
        authPresent: true,
        sourceDir: path.dirname(hostAgyToken),
        files: [hostAgyToken],
      },
    };

    // Selecting ONLY codex must NEVER stage or touch Antigravity credentials.
    stageReadOnlyAuthCopies(codexOnlyHome, tmpRoot, hostAuth, hostHome, [
      "codex",
    ]);
    expect(existsSync(path.join(codexOnlyHome, ".codex", "auth.json"))).toBe(
      true,
    );
    expect(existsSync(path.join(codexOnlyHome, ".gemini"))).toBe(false);

    // Selecting ONLY antigravity must NEVER stage or touch Codex credentials.
    stageReadOnlyAuthCopies(agyOnlyHome, tmpRoot, hostAuth, hostHome, [
      "antigravity",
    ]);
    expect(
      existsSync(
        path.join(
          agyOnlyHome,
          ".gemini",
          "antigravity-cli",
          "antigravity-oauth-token",
        ),
      ),
    ).toBe(true);
    expect(existsSync(path.join(agyOnlyHome, ".codex"))).toBe(false);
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

    // Round 3 P1-3: strictly require reply count === 1 in BOTH phases.
    // Synthetic [2, 1] and [1, 2] replays with a valid first reply followed by
    // an extra ERROR/BAD or duplicate message MUST fail closed!
    const validP1 = `PHASE1_OK ${phase1Token}`;
    const validP2 = `PHASE2_OK ${phase2AckToken} ${phase1Token} ${legacyFileToken}`;

    // Baseline [1, 1] passes both phases.
    expect(
      validatePhase1LiveReplies({
        runReplyIds: ["msg-p1-1"],
        runReplyBodies: [validP1],
        roomAgentReplies: [{ id: "msg-p1-1", body: validP1 }],
        phase1Token,
      }),
    ).toEqual({ ok: true, tokenVerified: true });
    expect(
      validatePhase2LiveReplies({
        runReplyIds: ["msg-p2-1"],
        runReplyBodies: [validP2],
        roomAgentReplies: [{ id: "msg-p2-1", body: validP2 }],
        phase2AckToken,
        phase1Token,
        legacyFileToken,
      }),
    ).toEqual({
      ok: true,
      ackVerified: true,
      memoryVerified: true,
      legacyFileVerified: true,
    });

    // [2, 1] cases: Phase 1 has 2 replies (valid first + ERROR/BAD/duplicate), Phase 2 has 1 valid reply.
    for (const trailingP1 of [
      "ERROR: unexpected tool failure",
      "BAD",
      validP1,
    ]) {
      const p1MultiRun = validatePhase1LiveReplies({
        runReplyIds: ["msg-p1-1", "msg-p1-2"],
        runReplyBodies: [validP1, trailingP1],
        roomAgentReplies: [
          { id: "msg-p1-1", body: validP1 },
          { id: "msg-p1-2", body: trailingP1 },
        ],
        phase1Token,
      });
      expect(p1MultiRun.ok).toBe(false);
      expect(p1MultiRun.tokenVerified).toBe(false);

      // Even if runReplyIds only linked the 1st message, an extra Room reply by the agent must fail!
      const p1ExtraRoom = validatePhase1LiveReplies({
        runReplyIds: ["msg-p1-1"],
        runReplyBodies: [validP1],
        roomAgentReplies: [
          { id: "msg-p1-1", body: validP1 },
          { id: "msg-p1-extra", body: trailingP1 },
        ],
        phase1Token,
      });
      expect(p1ExtraRoom.ok).toBe(false);
      expect(p1ExtraRoom.tokenVerified).toBe(false);
    }

    // [1, 2] cases: Phase 1 has 1 valid reply, Phase 2 has 2 replies (valid first + ERROR/BAD/duplicate).
    for (const trailingP2 of ["ERROR: failed after send", "BAD", validP2]) {
      const p2MultiRun = validatePhase2LiveReplies({
        runReplyIds: ["msg-p2-1", "msg-p2-2"],
        runReplyBodies: [validP2, trailingP2],
        roomAgentReplies: [
          { id: "msg-p2-1", body: validP2 },
          { id: "msg-p2-2", body: trailingP2 },
        ],
        phase2AckToken,
        phase1Token,
        legacyFileToken,
      });
      expect(p2MultiRun.ok).toBe(false);
      expect(p2MultiRun.ackVerified).toBe(false);
      expect(p2MultiRun.memoryVerified).toBe(false);
      expect(p2MultiRun.legacyFileVerified).toBe(false);

      const p2ExtraRoom = validatePhase2LiveReplies({
        runReplyIds: ["msg-p2-1"],
        runReplyBodies: [validP2],
        roomAgentReplies: [
          { id: "msg-p2-1", body: validP2 },
          { id: "msg-p2-extra", body: trailingP2 },
        ],
        phase2AckToken,
        phase1Token,
        legacyFileToken,
      });
      expect(p2ExtraRoom.ok).toBe(false);
      expect(p2ExtraRoom.ackVerified).toBe(false);
      expect(p2ExtraRoom.memoryVerified).toBe(false);
      expect(p2ExtraRoom.legacyFileVerified).toBe(false);
    }

    // Round 4 P1-3: author_actor_id on real TeamHub messages is agent.actorId
    // (DISTINCT from agent.agentId / agent_management_id). Verify [1, 1] passes
    // via actorId, agentId does NOT falsely match, and [2, 1]/[1, 2]/0 fail!
    const syntheticAgent = {
      agentId: "agent_mgmt_019d_distinct",
      actorId: "actor_agent_019d_distinct",
    };
    const humanActorId = "actor_owner_019d";
    const roomAfterP1 = [
      { id: "msg-h1", author_actor_id: humanActorId, body: "human turn 1" },
      {
        id: "msg-p1-1",
        author_actor_id: syntheticAgent.actorId,
        body: validP1,
      },
    ];
    expect(
      selectRoomRepliesByActor(roomAfterP1, syntheticAgent.agentId),
    ).toEqual([]);
    const selectedP1 = selectRoomRepliesByActor(
      roomAfterP1,
      syntheticAgent.actorId,
    );
    expect(selectedP1).toEqual([{ id: "msg-p1-1", body: validP1 }]);
    expect(
      validatePhase1LiveReplies({
        runReplyIds: ["msg-p1-1"],
        runReplyBodies: [validP1],
        roomAgentReplies: selectedP1,
        phase1Token,
      }),
    ).toEqual({ ok: true, tokenVerified: true });

    const p1Ids = new Set(selectedP1.map((m) => m.id));
    const roomAfterP2 = [
      ...roomAfterP1,
      { id: "msg-h2", author_actor_id: humanActorId, body: "human turn 2" },
      {
        id: "msg-p2-1",
        author_actor_id: syntheticAgent.actorId,
        body: validP2,
      },
    ];
    const selectedP2 = selectRoomRepliesByActor(
      roomAfterP2,
      syntheticAgent.actorId,
      p1Ids,
    );
    expect(selectedP2).toEqual([{ id: "msg-p2-1", body: validP2 }]);
    expect(
      selectRoomRepliesByActor(roomAfterP2, syntheticAgent.actorId),
    ).toHaveLength(2);
    expect(
      validatePhase2LiveReplies({
        runReplyIds: ["msg-p2-1"],
        runReplyBodies: [validP2],
        roomAgentReplies: selectedP2,
        phase2AckToken,
        phase1Token,
        legacyFileToken,
      }),
    ).toEqual({
      ok: true,
      ackVerified: true,
      memoryVerified: true,
      legacyFileVerified: true,
    });

    // [1, 2] with actorId: extra agent message in Room during Phase 2 MUST fail.
    const roomAfterP2Extra = [
      ...roomAfterP2,
      {
        id: "msg-p2-2",
        author_actor_id: syntheticAgent.actorId,
        body: "ERROR: trailing failure",
      },
    ];
    expect(
      validatePhase2LiveReplies({
        runReplyIds: ["msg-p2-1"],
        runReplyBodies: [validP2],
        roomAgentReplies: selectRoomRepliesByActor(
          roomAfterP2Extra,
          syntheticAgent.actorId,
          p1Ids,
        ),
        phase2AckToken,
        phase1Token,
        legacyFileToken,
      }).ok,
    ).toBe(false);

    // 0-reply cases must also fail closed in both phases.
    expect(
      validatePhase1LiveReplies({
        runReplyIds: [],
        runReplyBodies: [],
        roomAgentReplies: [],
        phase1Token,
      }).ok,
    ).toBe(false);
    expect(
      validatePhase2LiveReplies({
        runReplyIds: [],
        runReplyBodies: [],
        roomAgentReplies: [],
        phase2AckToken,
        phase1Token,
        legacyFileToken,
      }).ok,
    ).toBe(false);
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

  it.each([
    ["darwin", 501, 63],
    ["darwin", 4294967294, 56],
    ["linux", 1000, 64],
    ["linux", 4294967294, 58],
  ] as const)(
    "budgets the tsx socket in bytes on %s for uid %i",
    (platform, uid, limit) => {
      const root = "/" + "x".repeat(limit - 1);
      const fallback = () => "/tmp";
      expect(signalTempParent(root, platform, uid, fallback)).toBe(root);
      const tooLong = root.slice(0, -1) + "\u00e9";
      expect(signalTempParent(tooLong, platform, uid, fallback)).toBe("/tmp");
      expect(() =>
        signalTempParent(tooLong, platform, uid, () => tooLong),
      ).toThrow(/No temp root fits/);
    },
  );

  it("keeps the configured Windows temp root for named pipes", () => {
    const parent = "C:\\temp\\" + "x".repeat(128);
    expect(signalTempParent(parent, "win32", 0, () => "/tmp")).toBe(parent);
  });

  it.each(["auth", "pg"] as const)(
    "isolates %s prebuilt roots with or without an inherited RUNNER_TEMP",
    (kind) => {
      for (const baseEnv of [{}, { RUNNER_TEMP: "/unrelated" }]) {
        const { env, fakeBinDir, fakeCliDir, isolatedTmp } = makeSignalFixture(
          kind,
          "SIGINT",
          baseEnv,
        );
        const tmpRoot = mkdtempSync(path.join(isolatedTmp, liveTempPrefix()));
        const daemonBin = path.join(fakeBinDir, "daemon");
        const runner = buildMinimalLiveRunnerEnv({
          isolatedHome: path.join(tmpRoot, "home"),
          tmpRoot,
          binaries: { daemonBin, cliDir: fakeCliDir },
          baseEnv: env,
        });
        expect(runner.TMPDIR).toBe(tmpRoot);
        expect(runner.RUNNER_TEMP).toBe(
          process.platform === "win32"
            ? (baseEnv.RUNNER_TEMP ?? isolatedTmp)
            : fakeBinDir,
        );
        expect(runner.LINGER_P0_DAEMON_BINARY).toBe(daemonBin);
        expect(runner.LINGER_P0_TEAMHUB_CLI_DIR).toBe(fakeCliDir);
      }
    },
  );

  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    it(`cleans up staged credentials, temp directories, and child processes with zero residue on ${signal}`, async () => {
      const { fakeHome, isolatedTmp, fakeBinDir, fakeCliDir, env } =
        makeSignalFixture("auth", signal);

      // Stage BOTH codex AND antigravity mock credentials in fakeHome so we also
      // prove `--runtimes codex` NEVER copies Antigravity credentials into tmpRoot (P1-5).
      mkdirSync(path.join(fakeHome, ".gemini", "antigravity-cli"), {
        recursive: true,
      });
      writeFileSync(
        path.join(fakeHome, ".codex", "auth.json"),
        JSON.stringify({
          api_key: ["sk", "-mock-signal-secret-1234567890"].join(""),
        }),
        { mode: 0o600 },
      );
      writeFileSync(
        path.join(
          fakeHome,
          ".gemini",
          "antigravity-cli",
          "antigravity-oauth-token",
        ),
        JSON.stringify({
          refresh_token: "must-never-be-copied-for-codex-only",
        }),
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
          env,
          stdio: ["ignore", "pipe", "pipe"],
        },
      );

      const findStagedAuth = (): boolean => {
        for (const entry of readdirSync(isolatedTmp)) {
          if (!entry.startsWith(liveTempPrefix())) continue;
          const staged = path.join(
            isolatedTmp,
            entry,
            "home",
            "codex",
            ".codex",
            "auth.json",
          );
          if (existsSync(staged)) {
            // Confirm Antigravity credentials were NEVER staged when only codex was selected!
            expect(
              existsSync(path.join(isolatedTmp, entry, "home", "antigravity")),
            ).toBe(false);
            expect(
              existsSync(
                path.join(isolatedTmp, entry, "home", "codex", ".gemini"),
              ),
            ).toBe(false);
            return true;
          }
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

      const {
        harnessRoot,
        fakeHome,
        isolatedTmp,
        fakeBinDir,
        fakeCliDir,
        env,
      } = makeSignalFixture("pg", signal);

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
            ...env,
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
