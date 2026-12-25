#!/usr/bin/env node
/**
 * Automated v0.9.0 -> v0.14.0 (HEAD) `stable` Channel Upgrade & Rollback Rehearsal.
 *
 * Strictly isolated & non-mutating:
 *   - Never touches live user databases or live LingerX data directories.
 *   - Never creates git tags, pushes commits, or mutates GitHub Releases.
 *
 * Phases:
 *   1. Migration inventory audit (`01015` v0.9.0 cutoff -> HEAD): verifies
 *      strictly monotonic SQL numbering, detects explicit `forward-only`
 *      barriers (01034, 01035), and records rollback quiesce requirements.
 *   2. Real PostgreSQL upgrade & dual-path rollback rehearsal (skipped when
 *      `--dry-run-only` is set): launches a private ephemeral PostgreSQL
 *      cluster under `os.tmpdir()` on `127.0.0.1:<ephemeral-port>` (or uses
 *      a caller-authorized `TEST_DATABASE_URL`), runs
 *      `TestStableV090UpgradeAndRollbackRehearsal`, and tears down cleanly.
 *   3. `stable` channel promotion dry-run simulation: exercises
 *      `selectStableRelease()` from `scripts/ci/release-channels.mjs` across
 *      pre-soak, incomplete-asset, failed-CI, and >=72h-soaked green scenarios.
 */

import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  DAY_MS,
  STABLE_SOAK_MS,
  hasRequiredAssets,
  requiredAssetsForVersion,
  selectStableRelease,
  weekStart,
} from "./release-channels.mjs";

export const V090_MIGRATION_CUTOFF = 1015;
const MIGRATION_FILE_RE = /^(\d{5})_([a-z0-9_]+)\.sql$/;
const FORWARD_ONLY_RE = /forward-only/i;

const repoRoot = fileURLToPath(new URL("../..", import.meta.url));

function canonicalizePath(targetPath) {
  const abs = path.resolve(targetPath);
  const tail = [];
  let cursor = abs;
  while (!existsSync(cursor)) {
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    tail.unshift(path.basename(cursor));
    cursor = parent;
  }
  let base = cursor;
  if (existsSync(cursor)) {
    try {
      base = realpathSync(cursor);
    } catch {
      base = cursor;
    }
  }
  return tail.length > 0 ? path.join(base, ...tail) : base;
}

function isSameOrDescendant(candidate, parent) {
  return candidate === parent || candidate.startsWith(`${parent}${path.sep}`);
}

export function forbiddenLiveUserDirectories(
  homeDir = os.homedir(),
  env = process.env,
) {
  const homes = [
    ...new Set([path.resolve(homeDir), canonicalizePath(homeDir)]),
  ];
  const entries = [];
  for (const root of homes) {
    entries.push(
      path.join(root, ".lingerx"),
      path.join(root, ".linger"),
      path.join(root, "Library", "Application Support", "LingerX"),
      path.join(root, "Library", "Application Support", "Linger"),
      path.join(root, ".config", "linger"),
      path.join(root, ".config", "lingerx"),
      path.join(root, ".local", "share", "linger"),
      path.join(root, ".local", "share", "lingerx"),
    );
  }
  for (const key of ["XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME"]) {
    const raw = String(env?.[key] ?? "").trim();
    if (!raw) continue;
    for (const xdgRoot of [path.resolve(raw), canonicalizePath(raw)]) {
      entries.push(path.join(xdgRoot, "linger"), path.join(xdgRoot, "lingerx"));
    }
  }
  const expanded = new Set();
  for (const item of entries) {
    expanded.add(path.resolve(item));
    expanded.add(canonicalizePath(item));
  }
  return [...expanded];
}

export function assertSafeOutputPath(
  outputPath,
  homeDir = os.homedir(),
  env = process.env,
) {
  if (!outputPath) return;
  const rawResolved = path.resolve(outputPath);
  const canonicalResolved = canonicalizePath(outputPath);
  for (const forbidden of forbiddenLiveUserDirectories(homeDir, env)) {
    if (
      isSameOrDescendant(rawResolved, forbidden) ||
      isSameOrDescendant(canonicalResolved, forbidden)
    ) {
      throw new Error(
        `Isolation violation: refusing to write rehearsal output inside live user directory ${forbidden}`,
      );
    }
  }
}

export function auditMigrationsSinceV090(
  migrationsDir = path.join(repoRoot, "apps/teamhub/migrations"),
  cutoffVersion = V090_MIGRATION_CUTOFF,
) {
  const entries = readdirSync(migrationsDir)
    .filter((name) => name.endsWith(".sql"))
    .sort();

  const seenVersions = new Set();
  let previousVersion = 0;
  let hasBaselineCutoff = false;
  const forwardMigrations = [];
  const forwardOnlyBarriers = [];
  let latestVersion = 0;
  let latestFile = "";

  for (const file of entries) {
    const match = MIGRATION_FILE_RE.exec(file);
    if (!match) {
      throw new Error(`Invalid migration filename format: ${file}`);
    }
    const version = Number(match[1]);
    if (seenVersions.has(version)) {
      throw new Error(`Duplicate migration version detected: ${version}`);
    }
    if (version <= previousVersion) {
      throw new Error(
        `Non-monotonic migration version ${version} after ${previousVersion}`,
      );
    }
    seenVersions.add(version);
    previousVersion = version;
    latestVersion = version;
    latestFile = file;

    if (version === cutoffVersion) {
      hasBaselineCutoff = true;
    }
    if (version > cutoffVersion) {
      const sqlText = readFileSync(path.join(migrationsDir, file), "utf8");
      const downIndex = sqlText.indexOf("-- +goose Down");
      const downSection = downIndex >= 0 ? sqlText.slice(downIndex) : "";
      const hasDown = downIndex >= 0;
      const isForwardOnly = !hasDown || FORWARD_ONLY_RE.test(downSection);
      const record = {
        version,
        file,
        hasDown,
        forwardOnly: isForwardOnly,
      };
      forwardMigrations.push(record);
      if (isForwardOnly) {
        forwardOnlyBarriers.push({ version, file });
      }
    }
  }

  if (!hasBaselineCutoff) {
    throw new Error(
      `v0.9.0 baseline migration ${cutoffVersion} not found in ${migrationsDir}`,
    );
  }

  return {
    cutoffVersion,
    latestVersion,
    latestFile,
    totalForwardCount: forwardMigrations.length,
    forwardOnlyBarriers,
    requiresLogicalBackupForFullRollback: forwardOnlyBarriers.length > 0,
    migrations: forwardMigrations,
  };
}

export function simulateStablePromotionPolicy({
  previousStable = "0.9.0",
  candidateVersion = "0.14.0",
  candidateSha = "8e28415d88bd",
  nowMs = Date.UTC(2026, 11, 28, 0, 15, 0),
} = {}) {
  const weekCut = weekStart(nowMs);
  const fullAssets = [
    ...requiredAssetsForVersion(candidateVersion),
    `LingerX-${candidateVersion}-macos-arm64.dmg`,
    `LingerX-${candidateVersion}-windows-x64-portable.zip`,
    `LingerX-${candidateVersion}-android-arm64.apk`,
  ];

  const baseRelease = {
    version: candidateVersion,
    tagName: `v${candidateVersion}`,
    commitSha: candidateSha,
    draft: false,
    prerelease: false,
    assets: fullAssets,
    notes: "Standard non-urgent release candidate.",
  };

  // Scenario 1: Published only 24h before Monday cut (< 72h soak) -> must hold at v0.9.0.
  const preSoak = selectStableRelease(
    [
      {
        ...baseRelease,
        publishedAt: new Date(weekCut - DAY_MS).toISOString(),
      },
    ],
    {
      nowMs,
      previousVersion: previousStable,
      ciStatusBySha: { [candidateSha]: "success" },
    },
  );

  // Scenario 2: Soaked >= 72h, but missing manifest.json.sig -> must hold at v0.9.0.
  const incompleteAssets = selectStableRelease(
    [
      {
        ...baseRelease,
        publishedAt: new Date(
          weekCut - STABLE_SOAK_MS - 3_600_000,
        ).toISOString(),
        assets: fullAssets.filter((name) => name !== "manifest.json.sig"),
      },
    ],
    {
      nowMs,
      previousVersion: previousStable,
      ciStatusBySha: { [candidateSha]: "success" },
    },
  );

  // Scenario 3: Soaked >= 72h with all assets, but CI conclusion failed -> must hold at v0.9.0.
  const failedCi = selectStableRelease(
    [
      {
        ...baseRelease,
        publishedAt: new Date(
          weekCut - STABLE_SOAK_MS - 3_600_000,
        ).toISOString(),
      },
    ],
    {
      nowMs,
      previousVersion: previousStable,
      ciStatusBySha: { [candidateSha]: "failure" },
    },
  );

  // Scenario 4: Soaked >= 72h, all 9 signed assets present, CI green -> promotes cleanly.
  const soakedGreen = selectStableRelease(
    [
      {
        ...baseRelease,
        publishedAt: new Date(
          weekCut - STABLE_SOAK_MS - 3_600_000,
        ).toISOString(),
      },
    ],
    {
      nowMs,
      previousVersion: previousStable,
      ciStatusBySha: { [candidateSha]: "success" },
    },
  );

  const checks = {
    allRequiredAssetsPresent: hasRequiredAssets(candidateVersion, fullAssets),
    holdsBeforeSoak:
      preSoak.action === "keep" && preSoak.version === previousStable,
    blocksIncompleteAssets:
      incompleteAssets.action === "keep" &&
      incompleteAssets.version === previousStable,
    blocksFailedCi:
      failedCi.action === "keep" && failedCi.version === previousStable,
    promotesAfterSoak:
      soakedGreen.action === "promote" &&
      soakedGreen.version === candidateVersion &&
      soakedGreen.reason === "weekly-soak",
  };

  const ok = Object.values(checks).every(Boolean);
  return {
    ok,
    previousStable,
    candidateVersion,
    requiredAssetCount: requiredAssetsForVersion(candidateVersion).length,
    fullAssetCount: fullAssets.length,
    checks,
    selections: {
      preSoak,
      incompleteAssets,
      failedCi,
      soakedGreen,
    },
  };
}

function reserveEphemeralPort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        srv.close(() => reject(new Error("failed to allocate loopback port")));
        return;
      }
      const { port } = addr;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

function findPostgresBinDir() {
  const candidates = [
    process.env.LINGER_REHEARSAL_PG_BIN,
    "/opt/homebrew/opt/postgresql@17/bin",
    "/opt/homebrew/opt/postgresql/bin",
    "/opt/homebrew/bin",
    "/usr/local/opt/postgresql@17/bin",
    "/usr/local/bin",
    "/usr/lib/postgresql/17/bin",
    "/usr/bin",
  ].filter(Boolean);

  for (const dir of candidates) {
    if (
      existsSync(path.join(dir, "initdb")) &&
      existsSync(path.join(dir, "pg_ctl")) &&
      existsSync(path.join(dir, "psql")) &&
      existsSync(path.join(dir, "pg_dump"))
    ) {
      return dir;
    }
  }
  return "";
}

async function runPostgresUpgradeRollbackRehearsal({
  rootDir = repoRoot,
} = {}) {
  const startedAt = Date.now();
  const teamhubDir = path.join(rootDir, "apps/teamhub");

  if (
    process.env.TEST_DATABASE_URL &&
    process.env.TEAMHUB_ALLOW_EXTERNAL_TEST_DATABASE === "1" &&
    process.env.TEAMHUB_TEST_RUN_TOKEN
  ) {
    const goRes = spawnSync(
      "go",
      [
        "test",
        "-trimpath",
        "-tags=integration_migration_history",
        "./tests/integration",
        "-count=1",
        "-v",
        "-run",
        "^TestStableV090UpgradeAndRollbackRehearsal$",
      ],
      {
        cwd: teamhubDir,
        env: { ...process.env, CGO_ENABLED: "0" },
        encoding: "utf8",
        maxBuffer: 32 * 1024 * 1024,
      },
    );
    return {
      ok: goRes.status === 0,
      mode: "external-authorized-db",
      durationMs: Date.now() - startedAt,
      exitCode: goRes.status,
      outputTail: `${goRes.stdout ?? ""}${goRes.stderr ?? ""}`.slice(-4000),
    };
  }

  const pgBinDir = findPostgresBinDir();
  if (!pgBinDir) {
    throw new Error(
      "PostgreSQL binaries (initdb, pg_ctl, psql, pg_dump) not found; set LINGER_REHEARSAL_PG_BIN or pass --dry-run-only",
    );
  }

  const tempRoot = mkdtempSync(
    path.join(os.tmpdir(), "linger-stable-rehearsal-"),
  );
  const pgDataDir = path.join(tempRoot, "pgdata");
  const pgLogFile = path.join(tempRoot, "postgres.log");

  const port = await reserveEphemeralPort();
  const runToken = `rehearsal-${process.pid}-${Date.now()}`;
  const envWithPg = {
    ...process.env,
    PATH: `${pgBinDir}${path.delimiter}${process.env.PATH ?? ""}`,
    CGO_ENABLED: "0",
  };
  let started = false;

  try {
    const initRes = spawnSync(
      path.join(pgBinDir, "initdb"),
      [
        "-D",
        pgDataDir,
        "-U",
        "teamhub",
        "--auth=trust",
        "--encoding=UTF8",
        "--no-locale",
      ],
      { env: envWithPg, encoding: "utf8" },
    );
    if (initRes.status !== 0) {
      throw new Error(
        `initdb failed (${initRes.status}): ${initRes.stderr || initRes.stdout}`,
      );
    }

    const startRes = spawnSync(
      path.join(pgBinDir, "pg_ctl"),
      [
        "-D",
        pgDataDir,
        "-l",
        pgLogFile,
        "-w",
        "-o",
        `-h 127.0.0.1 -p ${port} -c unix_socket_directories= -F`,
        "start",
      ],
      { env: envWithPg, encoding: "utf8" },
    );
    if (startRes.status !== 0) {
      const logTail = existsSync(pgLogFile)
        ? readFileSync(pgLogFile, "utf8").slice(-2000)
        : "";
      throw new Error(
        `pg_ctl start failed (${startRes.status}): ${startRes.stderr || startRes.stdout}\n${logTail}`,
      );
    }
    started = true;

    const createRes = spawnSync(
      path.join(pgBinDir, "psql"),
      [
        "-h",
        "127.0.0.1",
        "-p",
        String(port),
        "-U",
        "teamhub",
        "-d",
        "postgres",
        "-v",
        "ON_ERROR_STOP=1",
        "-c",
        "CREATE DATABASE teamhub_test_control;",
      ],
      { env: envWithPg, encoding: "utf8" },
    );
    if (createRes.status !== 0) {
      throw new Error(
        `create control DB failed: ${createRes.stderr || createRes.stdout}`,
      );
    }

    const sentinelRes = spawnSync(
      path.join(pgBinDir, "psql"),
      [
        "-h",
        "127.0.0.1",
        "-p",
        String(port),
        "-U",
        "teamhub",
        "-d",
        "teamhub_test_control",
        "-v",
        "ON_ERROR_STOP=1",
        "-c",
        `CREATE TABLE teamhub_test_sentinel(run_token text primary key); INSERT INTO teamhub_test_sentinel(run_token) VALUES ('${runToken}');`,
      ],
      { env: envWithPg, encoding: "utf8" },
    );
    if (sentinelRes.status !== 0) {
      throw new Error(
        `bind sentinel failed: ${sentinelRes.stderr || sentinelRes.stdout}`,
      );
    }

    const testDbUrl = `postgres://teamhub@127.0.0.1:${port}/teamhub_test_control?sslmode=disable`;
    const goRes = spawnSync(
      "go",
      [
        "test",
        "-trimpath",
        "-tags=integration_migration_history",
        "./tests/integration",
        "-count=1",
        "-v",
        "-run",
        "^TestStableV090UpgradeAndRollbackRehearsal$",
      ],
      {
        cwd: teamhubDir,
        env: {
          ...envWithPg,
          TEST_DATABASE_URL: testDbUrl,
          TEAMHUB_ALLOW_EXTERNAL_TEST_DATABASE: "1",
          TEAMHUB_TEST_RUN_TOKEN: runToken,
        },
        encoding: "utf8",
        maxBuffer: 32 * 1024 * 1024,
      },
    );

    return {
      ok: goRes.status === 0,
      mode: "ephemeral-local-postgres",
      durationMs: Date.now() - startedAt,
      exitCode: goRes.status,
      outputTail: `${goRes.stdout ?? ""}${goRes.stderr ?? ""}`.slice(-4000),
    };
  } finally {
    if (started) {
      spawnSync(
        path.join(pgBinDir, "pg_ctl"),
        ["-D", pgDataDir, "-m", "immediate", "stop"],
        { env: envWithPg, encoding: "utf8" },
      );
    }
    rmSync(tempRoot, { recursive: true, force: true });
  }
}

export function renderRehearsalMarkdown(report) {
  const barriers =
    report.migrationAudit.forwardOnlyBarriers.length > 0
      ? report.migrationAudit.forwardOnlyBarriers
          .map((b) => `\`${b.file}\``)
          .join(", ")
      : "none";
  return [
    "# Stable Channel Upgrade & Rollback Rehearsal",
    "",
    `- **Status**: ${report.ok ? "PASS" : "FAIL"}`,
    `- **Baseline -> Target**: \`v0.9.0\` (schema \`${report.migrationAudit.cutoffVersion}\`) -> \`v${report.channelSimulation.candidateVersion}\` (schema \`${report.migrationAudit.latestVersion}\`, \`${report.migrationAudit.latestFile}\`)`,
    `- **Forward migrations**: ${report.migrationAudit.totalForwardCount}`,
    `- **Forward-only rollback barriers**: ${barriers}`,
    `- **Pre-upgrade logical backup required**: ${report.migrationAudit.requiresLogicalBackupForFullRollback ? "yes" : "no"}`,
    `- **Database rehearsal**: ${report.databaseRehearsal.skipped ? "skipped (--dry-run-only)" : `${report.databaseRehearsal.ok ? "PASS" : "FAIL"} (${report.databaseRehearsal.mode}, ${report.databaseRehearsal.durationMs}ms)`}`,
    `- **Channel dry-run policy**: ${report.channelSimulation.ok ? "PASS" : "FAIL"} (holdsBeforeSoak=${report.channelSimulation.checks.holdsBeforeSoak}, blocksIncompleteAssets=${report.channelSimulation.checks.blocksIncompleteAssets}, blocksFailedCi=${report.channelSimulation.checks.blocksFailedCi}, promotesAfterSoak=${report.channelSimulation.checks.promotesAfterSoak})`,
    `- **Mutating release actions**: 0 tags created, 0 releases published`,
    "",
  ].join("\n");
}

export function parseArgs(argv) {
  const options = {
    dryRunOnly: false,
    targetVersion: "0.14.0",
    reportPath: "",
    markdownOut: "",
    help: false,
  };
  const nextValue = (index, flag) => {
    const value = argv[index + 1];
    if (!value || value.startsWith("--")) {
      throw new Error(`${flag} requires a value`);
    }
    return value;
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--dry-run-only") {
      options.dryRunOnly = true;
    } else if (arg === "--target-version") {
      options.targetVersion = nextValue(i, "--target-version");
      i += 1;
    } else if (arg === "--report") {
      options.reportPath = nextValue(i, "--report");
      i += 1;
    } else if (arg === "--markdown-out") {
      options.markdownOut = nextValue(i, "--markdown-out");
      i += 1;
    } else if (arg === "--help" || arg === "-h") {
      options.help = true;
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  return options;
}

function usageText() {
  return [
    "Usage: node scripts/ci/rehearse-stable-upgrade.mjs [options]",
    "  --dry-run-only            Audit migrations and channel dry-run policy without launching PostgreSQL",
    "  --target-version <x.y.z>  Target release version for dry-run channel policy simulation (default: 0.14.0)",
    "  --report <path>           Write sanitized JSON rehearsal report",
    "  --markdown-out <path>     Write Markdown rehearsal summary",
    "  --help                    Show usage",
  ].join("\n");
}

export async function runRehearsal(options) {
  assertSafeOutputPath(options.reportPath);
  assertSafeOutputPath(options.markdownOut);

  const migrationAudit = auditMigrationsSinceV090();
  const channelSimulation = simulateStablePromotionPolicy({
    candidateVersion: options.targetVersion,
  });
  const databaseRehearsal = options.dryRunOnly
    ? { ok: true, skipped: true, mode: "dry-run-only", durationMs: 0 }
    : {
        skipped: false,
        ...(await runPostgresUpgradeRollbackRehearsal()),
      };

  const report = {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    ok: Boolean(channelSimulation.ok && databaseRehearsal.ok),
    nonMutating: true,
    migrationAudit,
    databaseRehearsal,
    channelSimulation,
  };

  if (options.reportPath) {
    const dest = path.resolve(options.reportPath);
    mkdirSync(path.dirname(dest), { recursive: true });
    writeFileSync(dest, `${JSON.stringify(report, null, 2)}\n`);
  }
  if (options.markdownOut) {
    const dest = path.resolve(options.markdownOut);
    mkdirSync(path.dirname(dest), { recursive: true });
    writeFileSync(dest, renderRehearsalMarkdown(report));
  }
  return report;
}

async function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(
      `${error instanceof Error ? error.message : String(error)}\n${usageText()}\n`,
    );
    process.exit(2);
  }
  if (options.help) {
    process.stdout.write(`${usageText()}\n`);
    return;
  }
  try {
    const report = await runRehearsal(options);
    process.stdout.write(renderRehearsalMarkdown(report));
    process.exitCode = report.ok ? 0 : 1;
  } catch (error) {
    process.stderr.write(
      `rehearse-stable-upgrade failed: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exit(1);
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  void main();
}
