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
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { checkReport } from "../verification/evidence.mjs";
import {
  DAY_MS,
  STABLE_SOAK_MS,
  hasRequiredAssets,
  isStableVersion,
  normalizeVersion,
  requiredAssetsForVersion,
  selectStableRelease,
  weekStart,
} from "./release-channels.mjs";

export const V090_MIGRATION_CUTOFF = 1015;
const MIGRATION_FILE_RE = /^(\d{5})_([a-z0-9_]+)\.sql$/;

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
  const relative = path.relative(parent.toLowerCase(), candidate.toLowerCase());
  return (
    relative !== ".." &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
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
      path.join(root, ".local", "state", "linger"),
      path.join(root, ".local", "state", "lingerx"),
      path.join(root, ".cache", "linger"),
      path.join(root, ".cache", "lingerx"),
      path.join(root, "AppData", "Local", "Linger"),
      path.join(root, "AppData", "Local", "LingerX"),
      path.join(root, "AppData", "Roaming", "Linger"),
      path.join(root, "AppData", "Roaming", "LingerX"),
    );
  }
  if (env.LINGER_HOME?.trim()) entries.push(env.LINGER_HOME.trim());
  for (const key of [
    "XDG_CONFIG_HOME",
    "XDG_DATA_HOME",
    "XDG_STATE_HOME",
    "XDG_CACHE_HOME",
    "APPDATA",
    "LOCALAPPDATA",
  ]) {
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
  const reject = () => {
    throw new Error(
      "Isolation violation: use a new report under test-results/ or a private linger-rehearsal-* temporary directory",
    );
  };
  if (
    outputPath
      .split(/[\\/]/)
      .some((part) => /^\.git[. ]*$/i.test(part) || part === "..") ||
    /[\\/]$/.test(outputPath) ||
    (process.platform !== "win32" && /[\\:]/.test(outputPath))
  )
    reject();
  const rawResolved = path.resolve(outputPath);
  const root = isSameOrDescendant(
    rawResolved,
    path.join(repoRoot, "test-results"),
  )
    ? repoRoot
    : os.tmpdir();
  const parts = path.relative(root, rawResolved).split(path.sep);
  if (
    parts.length < 2 ||
    (root === repoRoot
      ? parts[0] !== "test-results"
      : !/^linger-rehearsal-[\w-]+$/.test(parts[0]))
  )
    reject();

  // Treat the system temp alias (e.g. /var -> /private/var) as trusted, but
  // never follow links, including dangling links, inside the artifact tree.
  let dest = realpathSync(root);
  if (dest.split(path.sep).some((part) => /^\.git$/i.test(part))) reject();
  for (const [index, part] of parts.entries()) {
    if (/[. ]$|:/.test(part)) reject();
    dest = path.join(dest, part);
    const entry = lstatSync(dest, { throwIfNoEntry: false });
    if (entry && (!entry.isDirectory() || index === parts.length - 1)) reject();
    if (index === 0 && root !== repoRoot) {
      if (!entry) reject();
      if (
        process.getuid &&
        (entry.uid !== process.getuid() || (entry.mode & 0o077) !== 0)
      )
        reject();
    }
  }
  for (const forbidden of forbiddenLiveUserDirectories(homeDir, env)) {
    if (
      isSameOrDescendant(rawResolved, forbidden) ||
      isSameOrDescendant(dest, forbidden)
    ) {
      reject();
    }
  }
  return dest;
}

function writeReport(outputPath, content) {
  const dest = assertSafeOutputPath(outputPath);
  mkdirSync(path.dirname(dest), { recursive: true });
  writeFileSync(dest, content, { flag: "wx", mode: 0o600 });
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
  const retainedOnDown = [];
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
      const hasDown = downIndex >= 0;
      // Inventory the two explicit Down forms used in this history. A no-op
      // retains changes but lets Goose step down. The DB test proves the barrier.
      const downSQL = hasDown
        ? sqlText
            .slice(downIndex)
            .replace(/^\s*--.*$/gm, "")
            .trim()
        : "";
      const isForwardOnly =
        !hasDown || /^DO\s+\$\$\s*BEGIN\s+RAISE\s+EXCEPTION\b/i.test(downSQL);
      const record = {
        version,
        file,
        hasDown,
        forwardOnly: isForwardOnly,
      };
      forwardMigrations.push(record);
      if (isForwardOnly) {
        forwardOnlyBarriers.push({ version, file });
      } else if (/^SELECT\s+1\s*;?$/i.test(downSQL)) {
        retainedOnDown.push({ version, file });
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
    retainedOnDown,
    requiresLogicalBackupForFullRollback:
      forwardOnlyBarriers.length > 0 || retainedOnDown.length > 0,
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

export function findPostgresBinDir(
  platform = process.platform,
  env = process.env,
) {
  const windows = platform === "win32";
  const defaults = windows
    ? [
        path.join(
          env.ProgramFiles || "C:\\Program Files",
          "PostgreSQL",
          "17",
          "bin",
        ),
      ]
    : [
        "/opt/homebrew/opt/postgresql@17/bin",
        "/opt/homebrew/opt/postgresql/bin",
        "/opt/homebrew/bin",
        "/usr/local/opt/postgresql@17/bin",
        "/usr/local/bin",
        "/usr/lib/postgresql/17/bin",
        "/usr/bin",
      ];

  const binaries = ["initdb", "pg_ctl", "psql", "createdb", "postgres"];
  for (const dir of [env.LINGER_REHEARSAL_PG_BIN, ...defaults].filter(
    Boolean,
  )) {
    if (
      binaries.every((bin) =>
        existsSync(path.join(dir, windows ? `${bin}.exe` : bin)),
      )
    ) {
      return dir;
    }
  }
  return "";
}

const rehearsalTest = "TestStableV090UpgradeAndRollbackRehearsal";

export function databaseRehearsalResult(result) {
  const { status, stdout } = result;
  // Only retain structured outcomes. Even one truncated line of Go or wrapper
  // output can contain a DSN, a run token or data copied from the database.
  let failure = "";
  if (result.error) {
    failure =
      "Could not run the database rehearsal. Check Go, Bash and PostgreSQL 17 on PATH.";
  } else if (status !== 0) {
    failure = Number.isInteger(status)
      ? `Database rehearsal or cluster teardown failed (exit ${status}).`
      : "Database rehearsal terminated without an exit code.";
  } else {
    try {
      // A successful go test process can still mean a skipped or missing test.
      checkReport(
        { go: [rehearsalTest] },
        undefined,
        (stdout ?? "").split(/\r?\n/),
      );
    } catch {
      failure = `Missing or invalid pass evidence for ${rehearsalTest} (skips are not allowed).`;
    }
  }
  return {
    ok: status === 0 && !failure,
    exitCode: status,
    outputTail: failure.slice(0, 4000),
  };
}

async function runPostgresUpgradeRollbackRehearsal({
  rootDir = repoRoot,
} = {}) {
  const startedAt = Date.now();
  const external = Boolean(
    process.env.TEST_DATABASE_URL &&
    process.env.TEAMHUB_ALLOW_EXTERNAL_TEST_DATABASE === "1" &&
    process.env.TEAMHUB_TEST_RUN_TOKEN,
  );
  const env = { ...process.env, CGO_ENABLED: "0" };
  const command = [
    "go",
    "-C",
    "apps/teamhub",
    "test",
    "-trimpath",
    "-json",
    "-tags=integration_migration_history",
    "./tests/integration",
    "-count=1",
    "-timeout",
    "15m",
    "-run",
    `^${rehearsalTest}$`,
  ];
  if (!external) {
    const pgBinDir = findPostgresBinDir();
    if (!pgBinDir) {
      throw new Error(
        "PostgreSQL 17 binaries not found; set LINGER_REHEARSAL_PG_BIN or pass --dry-run-only",
      );
    }
    // Share verification's isolated cluster, signal traps and checked teardown.
    const windows = process.platform === "win32";
    env.E2E_REAL_PG_BIN = windows
      ? path.resolve(pgBinDir).replaceAll("\\", "/")
      : path.resolve(pgBinDir);
    env.TEAMHUB_TEST_POSTGRES_PORT = String(await reserveEphemeralPort());
    command.unshift(
      windows ? "bash.exe" : "bash",
      "scripts/verification/with-test-database.sh",
    );
  }

  const result = spawnSync(command[0], command.slice(1), {
    cwd: rootDir,
    env,
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
    windowsHide: true,
  });
  return {
    ...databaseRehearsalResult(result),
    mode: external ? "external-authorized-db" : "ephemeral-local-postgres",
    durationMs: Date.now() - startedAt,
  };
}

export function renderRehearsalMarkdown(report) {
  const files = (entries = []) =>
    entries.map(({ file }) => `\`${file}\``).join(", ") || "none";
  return [
    "# Stable Channel Upgrade & Rollback Rehearsal",
    "",
    `- **Status**: ${report.ok ? "PASS" : "FAIL"}`,
    `- **Baseline -> Target**: \`v0.9.0\` (schema \`${report.migrationAudit.cutoffVersion}\`) -> \`v${report.channelSimulation.candidateVersion}\` (schema \`${report.migrationAudit.latestVersion}\`, \`${report.migrationAudit.latestFile}\`)`,
    `- **Forward migrations**: ${report.migrationAudit.totalForwardCount}`,
    `- **Forward-only rollback barriers**: ${files(report.migrationAudit.forwardOnlyBarriers)}`,
    `- **Retained on Down**: ${files(report.migrationAudit.retainedOnDown)}`,
    `- **Pre-upgrade logical backup required**: ${report.migrationAudit.requiresLogicalBackupForFullRollback ? "yes" : "no"}`,
    `- **Database rehearsal**: ${report.databaseRehearsal.skipped ? "skipped (--dry-run-only)" : `${report.databaseRehearsal.ok ? "PASS" : "FAIL"} (${report.databaseRehearsal.mode}, ${report.databaseRehearsal.durationMs}ms)`}`,
    `- **Channel dry-run policy**: ${report.channelSimulation.ok ? "PASS" : "FAIL"} (holdsBeforeSoak=${report.channelSimulation.checks.holdsBeforeSoak}, blocksIncompleteAssets=${report.channelSimulation.checks.blocksIncompleteAssets}, blocksFailedCi=${report.channelSimulation.checks.blocksFailedCi}, promotesAfterSoak=${report.channelSimulation.checks.promotesAfterSoak})`,
    `- **Mutating release actions**: 0 tags created, 0 releases published`,
    "",
  ].join("\n");
}

function validateVersion(version) {
  if (!isStableVersion(version) || normalizeVersion(version) !== version) {
    throw new Error("--target-version requires x.y.z");
  }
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
    if (!value?.trim() || value.trimStart().startsWith("-")) {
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
      validateVersion(options.targetVersion);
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
    "  --report <path>           Create a new sanitized JSON rehearsal report",
    "  --markdown-out <path>     Create a new Markdown rehearsal summary",
    "  Output roots: repository test-results/ or a private linger-rehearsal-* directory under the system temp directory.",
    "  Local Windows rehearsals require Git Bash with OpenSSL, Go and PostgreSQL 17 (LINGER_REHEARSAL_PG_BIN).",
    "  --help                    Show usage",
  ].join("\n");
}

export async function runRehearsal(options) {
  if (options.targetVersion !== undefined)
    validateVersion(options.targetVersion);
  const json = assertSafeOutputPath(options.reportPath);
  const markdown = assertSafeOutputPath(options.markdownOut);
  if (
    json &&
    markdown &&
    (isSameOrDescendant(json, markdown) || isSameOrDescendant(markdown, json))
  ) {
    throw new Error(
      "--report and --markdown-out must refer to different files",
    );
  }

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
    writeReport(options.reportPath, `${JSON.stringify(report, null, 2)}\n`);
  }
  if (options.markdownOut) {
    writeReport(options.markdownOut, renderRehearsalMarkdown(report));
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
    if (!report.databaseRehearsal.ok) {
      process.stderr.write(`${report.databaseRehearsal.outputTail}\n`);
    }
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
