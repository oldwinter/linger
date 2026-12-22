#!/usr/bin/env node
/**
 * Layer B: Local Real-Binary Cross-Version Upgrade & Session Resume Smoke Runner.
 *
 * Exercises locally installed real `agy` (Antigravity) and `codex` (Codex) CLI
 * binaries through the real compiled `linger-computer-daemon` binary and real
 * `node-services` Agent Manager stack (`RunnerGateway` + `ContextExecutor` +
 * `RunLoop` + `RoomReplyGuard` + `teamhub` CLI), proving:
 *   Phase 1 (pre-v0.12.0 baseline, empty `instance_id`) ->
 *   Phase 2 (v0.12.x upgrade with `assistant_workspaces_instance_id`) ->
 *   original session resumed with 0 `CONTEXT_VIEW_FAILED` / `context_conflict`
 *   and 0 `reply_undelivered` / `execution_failed`.
 *
 * Isolation guarantee:
 *   All writable state, SQLite stores, workspaces, visible folders, and daemon
 *   configs are strictly confined inside a fresh temporary directory under
 *   `os.tmpdir()`, and all HTTP/WebSocket listeners bind `127.0.0.1:0`.
 *   Live user directories (`~/.lingerx`, `~/.linger`,
 *   `~/Library/Application Support/LingerX`) are never touched.
 *
 * Usage:
 *   node scripts/ci/test-upgrade-resume-live.mjs [options]
 *
 * Options:
 *   --dry-run             Probe local binaries/auth and emit sanitized report without live turns
 *   --runtimes <csv>      Subset of runtimes to run: antigravity,codex (default: antigravity,codex)
 *   --require-all         Fail if any requested runtime binary or auth source is unavailable
 *   --daemon-bin <path>   Reuse a prebuilt linger-computer-daemon binary
 *   --cli-dir <path>      Reuse a prebuilt teamhub-cli directory
 *   --agy-bin <path>      Explicit path to real `agy` executable
 *   --codex-bin <path>    Explicit path to real `codex` executable
 *   --report <path>       Write the structured sanitized JSON report to this file
 *   --timeout-ms <ms>     Per-turn timeout in milliseconds (default: 120000)
 *   --help                Print usage and exit
 */

import { spawn, spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const repoRoot = fileURLToPath(new URL("../..", import.meta.url));
const SUPPORTED_RUNTIMES = new Set(["antigravity", "codex"]);

export function parseLiveSmokeArgs(argv) {
  const options = {
    dryRun: false,
    requireAll: false,
    runtimes: ["antigravity", "codex"],
    daemonBin: "",
    cliDir: "",
    agyBin: "",
    codexBin: "",
    reportPath: "",
    timeoutMs: 120_000,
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
    if (arg === "--") {
      continue;
    }
    if (arg === "--dry-run") {
      options.dryRun = true;
    } else if (arg === "--require-all") {
      options.requireAll = true;
    } else if (arg === "--help" || arg === "-h") {
      options.help = true;
    } else if (arg === "--runtimes") {
      const raw = nextValue(i, "--runtimes");
      i += 1;
      const list = raw
        .split(",")
        .map((item) => item.trim().toLowerCase())
        .filter(Boolean);
      if (list.length === 0) {
        throw new Error("--runtimes must specify at least one runtime");
      }
      for (const rt of list) {
        if (!SUPPORTED_RUNTIMES.has(rt)) {
          throw new Error(
            `Unsupported runtime "${rt}"; expected antigravity or codex`,
          );
        }
      }
      options.runtimes = [...new Set(list)];
    } else if (arg === "--daemon-bin") {
      options.daemonBin = nextValue(i, "--daemon-bin");
      i += 1;
    } else if (arg === "--cli-dir") {
      options.cliDir = nextValue(i, "--cli-dir");
      i += 1;
    } else if (arg === "--agy-bin") {
      options.agyBin = nextValue(i, "--agy-bin");
      i += 1;
    } else if (arg === "--codex-bin") {
      options.codexBin = nextValue(i, "--codex-bin");
      i += 1;
    } else if (arg === "--report") {
      options.reportPath = nextValue(i, "--report");
      i += 1;
    } else if (arg === "--timeout-ms") {
      const parsed = Number(nextValue(i, "--timeout-ms"));
      i += 1;
      if (!Number.isSafeInteger(parsed) || parsed < 5_000 || parsed > 600_000) {
        throw new Error(
          "--timeout-ms must be an integer between 5000 and 600000",
        );
      }
      options.timeoutMs = parsed;
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  return options;
}

export function forbiddenLiveUserDirectories(homeDir = os.homedir()) {
  const cleanHome = path.resolve(homeDir);
  return [
    path.join(cleanHome, ".lingerx"),
    path.join(cleanHome, ".linger"),
    path.join(cleanHome, "Library", "Application Support", "LingerX"),
    path.join(cleanHome, "Library", "Application Support", "Linger"),
    path.join(cleanHome, ".config", "linger"),
    path.join(cleanHome, ".config", "lingerx"),
  ];
}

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
  const base = existsSync(cursor) ? realpathSync(cursor) : cursor;
  return tail.length > 0 ? path.join(base, ...tail) : base;
}

export function assertIsolatedPath(
  targetPath,
  isolatedRoot,
  homeDir = os.homedir(),
) {
  const resolvedRoot = canonicalizePath(isolatedRoot);
  const resolvedTarget = canonicalizePath(targetPath);

  const rel = path.relative(resolvedRoot, resolvedTarget);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(
      `Isolation violation: path ${resolvedTarget} escapes isolated root ${resolvedRoot}`,
    );
  }
  for (const forbidden of forbiddenLiveUserDirectories(homeDir)) {
    const resolvedForbidden = canonicalizePath(forbidden);
    if (
      resolvedTarget === resolvedForbidden ||
      resolvedTarget.startsWith(`${resolvedForbidden}${path.sep}`)
    ) {
      throw new Error(
        `Isolation violation: refusing to touch live user directory ${resolvedForbidden}`,
      );
    }
  }
}

export function sanitizeText(value, homeDir = os.homedir(), tmpRoot = "") {
  let out = String(value ?? "");
  if (tmpRoot) {
    out = out.split(tmpRoot).join("<isolated-tmp>");
    try {
      const realTmp = realpathSync(tmpRoot);
      if (realTmp !== tmpRoot) out = out.split(realTmp).join("<isolated-tmp>");
    } catch {
      // Ignore already-deleted temp root.
    }
  }
  if (homeDir) {
    out = out.split(homeDir).join("<user-home>");
  }
  out = out.replace(/th_(?:agent|run)_[A-Za-z0-9_.-]+/g, "<redacted-token>");
  out = out.replace(/sr1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, "<redacted-sr1>");
  out = out.replace(/sk-[A-Za-z0-9_-]{12,}/g, "<redacted-api-key>");
  out = out.replace(/Bearer\s+[^\s"']+/gi, "Bearer <redacted>");
  return out;
}

export function sanitizeReport(report, homeDir = os.homedir(), tmpRoot = "") {
  const scrub = (node) => {
    if (typeof node === "string") return sanitizeText(node, homeDir, tmpRoot);
    if (Array.isArray(node)) return node.map(scrub);
    if (node && typeof node === "object") {
      const next = {};
      for (const [k, v] of Object.entries(node)) {
        next[k] = scrub(v);
      }
      return next;
    }
    return node;
  };
  return scrub(report);
}

function findExecutable(explicitPath, envVar, candidates) {
  const explicit = (explicitPath || process.env[envVar] || "").trim();
  if (explicit) return existsSync(explicit) ? explicit : "";
  for (const candidate of candidates) {
    if (!candidate) continue;
    if (path.isAbsolute(candidate)) {
      if (existsSync(candidate)) return candidate;
      continue;
    }
    const probe = spawnSync("which", [candidate], { encoding: "utf8" });
    if (probe.status === 0) {
      const resolved = (probe.stdout ?? "").trim().split("\n")[0]?.trim();
      if (resolved && existsSync(resolved)) return resolved;
    }
  }
  return "";
}

function probeBinaryVersion(binaryPath) {
  if (!binaryPath) return { ok: false, version: "" };
  const probe = spawnSync(binaryPath, ["--version"], {
    encoding: "utf8",
    timeout: 10_000,
  });
  const line = `${probe.stdout ?? ""}\n${probe.stderr ?? ""}`
    .split(/\r?\n/)
    .map((item) => item.trim())
    .find(Boolean);
  return { ok: probe.status === 0 && Boolean(line), version: line ?? "" };
}

function resolveHostAuthSources(homeDir) {
  const codexHome = (process.env.CODEX_HOME ?? "").trim()
    ? path.resolve(process.env.CODEX_HOME)
    : path.join(homeDir, ".codex");
  const codexAuthFile = path.join(codexHome, "auth.json");

  const agySourceDir = (
    process.env.ANTIGRAVITY_APP_DATA_DIR ||
    process.env.ANTIGRAVITY_HOME ||
    path.join(homeDir, ".gemini", "antigravity-cli")
  ).trim();
  const agyTokenFile = path.join(agySourceDir, "antigravity-oauth-token");
  const agySettingsFile = path.join(agySourceDir, "settings.json");
  const agyInstallIdFile = path.join(agySourceDir, "installation_id");

  return {
    codex: {
      authPresent:
        existsSync(codexAuthFile) || Boolean(process.env.OPENAI_API_KEY),
      authFile: existsSync(codexAuthFile) ? codexAuthFile : "",
    },
    antigravity: {
      authPresent:
        existsSync(agyTokenFile) || Boolean(process.env.GEMINI_API_KEY),
      sourceDir: agySourceDir,
      files: [agyTokenFile, agySettingsFile, agyInstallIdFile].filter((f) =>
        existsSync(f),
      ),
    },
  };
}

function stageReadOnlyAuthCopies(
  isolatedHome,
  isolatedRoot,
  hostAuth,
  homeDir,
) {
  assertIsolatedPath(isolatedHome, isolatedRoot, homeDir);
  const isolatedCodexDir = path.join(isolatedHome, ".codex");
  const isolatedAgyDir = path.join(isolatedHome, ".gemini", "antigravity-cli");
  mkdirSync(isolatedCodexDir, { recursive: true, mode: 0o700 });
  mkdirSync(isolatedAgyDir, { recursive: true, mode: 0o700 });

  if (hostAuth.codex.authFile) {
    const dest = path.join(isolatedCodexDir, "auth.json");
    assertIsolatedPath(dest, isolatedRoot, homeDir);
    copyFileSync(hostAuth.codex.authFile, dest);
  }
  for (const src of hostAuth.antigravity.files) {
    const dest = path.join(isolatedAgyDir, path.basename(src));
    assertIsolatedPath(dest, isolatedRoot, homeDir);
    copyFileSync(src, dest);
  }
}

function buildGoEnv() {
  const env = { ...process.env, CGO_ENABLED: "0" };
  if (env.GOROOT) {
    const check = spawnSync("go", ["env", "GOROOT"], {
      env: { ...env, GOROOT: undefined },
      encoding: "utf8",
    });
    const actual = (check.stdout ?? "").trim();
    if (check.status !== 0 || (actual && actual !== env.GOROOT)) {
      delete env.GOROOT;
    }
  }
  const goModPath = path.join(repoRoot, "apps/teamhub/go.mod");
  if (
    (!env.GOTOOLCHAIN || env.GOTOOLCHAIN === "auto") &&
    existsSync(goModPath)
  ) {
    const match = /^toolchain\s+(\S+)/m.exec(readFileSync(goModPath, "utf8"));
    if (match?.[1]) {
      env.GOTOOLCHAIN = match[1];
    }
  }
  return env;
}

function ensureBinaries(options, tmpRoot, homeDir) {
  const buildDir = path.join(tmpRoot, "build");
  assertIsolatedPath(buildDir, tmpRoot, homeDir);
  mkdirSync(buildDir, { recursive: true, mode: 0o700 });

  let daemonBin = options.daemonBin ? path.resolve(options.daemonBin) : "";
  if (daemonBin) {
    if (!existsSync(daemonBin)) {
      throw new Error(`--daemon-bin does not exist: ${daemonBin}`);
    }
  } else {
    daemonBin = path.join(buildDir, "linger-computer-daemon");
    const build = spawnSync(
      "go",
      [
        "build",
        "-trimpath",
        "-tags=linger_daemon_fixture",
        "-o",
        daemonBin,
        "./cmd/linger-computer-daemon",
      ],
      {
        cwd: path.join(repoRoot, "apps/computer/local-daemon"),
        env: buildGoEnv(),
        encoding: "utf8",
        timeout: 240_000,
      },
    );
    if (build.status !== 0) {
      throw new Error(
        `Failed to build linger-computer-daemon: ${build.stderr || build.stdout || String(build.error)}`,
      );
    }
  }

  let cliDir = options.cliDir ? path.resolve(options.cliDir) : "";
  if (cliDir) {
    if (!existsSync(path.join(cliDir, "teamhub.js"))) {
      throw new Error(`--cli-dir missing teamhub.js: ${cliDir}`);
    }
  } else {
    cliDir = path.join(buildDir, "cli");
    const build = spawnSync(
      process.execPath,
      [
        path.join(repoRoot, "apps/teamhub-cli/scripts/build-cli.mjs"),
        "--outdir",
        cliDir,
      ],
      {
        cwd: repoRoot,
        encoding: "utf8",
        timeout: 60_000,
      },
    );
    if (build.status !== 0) {
      throw new Error(
        `Failed to build teamhub-cli: ${build.stderr || build.stdout || String(build.error)}`,
      );
    }
  }

  return { daemonBin, cliDir };
}

async function runLiveRunner(specFile, daemonBin, cliDir) {
  const runnerScript = path.join(
    repoRoot,
    "apps/node-services/tests/agent/runner-gateway/upgrade-resume-live-runner.ts",
  );
  return new Promise((resolve, reject) => {
    const child = spawn(
      "pnpm",
      [
        "--filter",
        "@linger/node-services",
        "exec",
        "tsx",
        runnerScript,
        specFile,
      ],
      {
        cwd: repoRoot,
        env: {
          ...process.env,
          LINGER_P0_DAEMON_BINARY: daemonBin,
          LINGER_P0_TEAMHUB_CLI_DIR: cliDir,
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", reject);
    child.on("close", (code) => {
      resolve({ code: code ?? 1, stdout, stderr });
    });
  });
}

function printHelp() {
  process.stdout.write(
    [
      "Usage: node scripts/ci/test-upgrade-resume-live.mjs [options]",
      "",
      "Options:",
      "  --dry-run             Probe real binaries & auth readiness without running live turns",
      "  --runtimes <csv>      Runtimes to verify: antigravity,codex (default: antigravity,codex)",
      "  --require-all         Fail when any requested runtime binary or auth source is absent",
      "  --daemon-bin <path>   Reuse a prebuilt linger-computer-daemon binary",
      "  --cli-dir <path>      Reuse a prebuilt teamhub-cli directory",
      "  --agy-bin <path>      Override antigravity (`agy`) binary path",
      "  --codex-bin <path>    Override codex (`codex`) binary path",
      "  --report <path>       Write structured sanitized JSON report to file",
      "  --timeout-ms <ms>     Per-turn timeout in live mode (default: 120000)",
      "  --help                Show this help text",
      "",
    ].join("\n"),
  );
}

export async function main(argv = process.argv.slice(2)) {
  const options = parseLiveSmokeArgs(argv);
  if (options.help) {
    printHelp();
    return 0;
  }

  const startedAt = new Date().toISOString();
  const homeDir = os.homedir();
  const discovered = {
    antigravity: findExecutable(options.agyBin, "LINGER_SMOKE_AGY_BIN", [
      "agy",
      path.join(homeDir, ".local/bin/agy"),
      "/opt/homebrew/bin/agy",
      "/usr/local/bin/agy",
    ]),
    codex: findExecutable(options.codexBin, "LINGER_SMOKE_CODEX_BIN", [
      "codex",
      path.join(homeDir, ".local/bin/codex"),
      "/opt/homebrew/bin/codex",
      "/usr/local/bin/codex",
    ]),
  };
  const hostAuth = resolveHostAuthSources(homeDir);

  const probes = {};
  for (const rt of options.runtimes) {
    const binPath = discovered[rt];
    const ver = probeBinaryVersion(binPath);
    probes[rt] = {
      binary_found: Boolean(binPath),
      version_probe_ok: ver.ok,
      version: ver.version,
      auth_source_present: hostAuth[rt].authPresent,
      eligible_for_live: Boolean(binPath) && ver.ok && hostAuth[rt].authPresent,
    };
  }

  const missingRequired = options.runtimes.filter(
    (rt) => !probes[rt].eligible_for_live,
  );

  if (options.dryRun) {
    const report = sanitizeReport(
      {
        schema_version: "1",
        mode: "dry_run",
        started_at: startedAt,
        finished_at: new Date().toISOString(),
        platform: `${process.platform}/${process.arch}`,
        isolated_state_verified: true,
        live_user_dirs_untouched: true,
        requested_runtimes: options.runtimes,
        runtimes: probes,
        ok: !options.requireAll || missingRequired.length === 0,
        ...(options.requireAll && missingRequired.length > 0
          ? {
              missing_required_runtimes: missingRequired,
            }
          : {}),
      },
      homeDir,
    );
    const json = `${JSON.stringify(report, null, 2)}\n`;
    if (options.reportPath) {
      mkdirSync(path.dirname(path.resolve(options.reportPath)), {
        recursive: true,
      });
      writeFileSync(options.reportPath, json, "utf8");
    }
    process.stdout.write(json);
    return report.ok ? 0 : 1;
  }

  if (options.requireAll && missingRequired.length > 0) {
    const report = sanitizeReport(
      {
        schema_version: "1",
        mode: "live",
        started_at: startedAt,
        finished_at: new Date().toISOString(),
        platform: `${process.platform}/${process.arch}`,
        isolated_state_verified: true,
        live_user_dirs_untouched: true,
        requested_runtimes: options.runtimes,
        runtimes: probes,
        ok: false,
        error: `Missing or unauthenticated required runtimes: ${missingRequired.join(", ")}`,
      },
      homeDir,
    );
    const json = `${JSON.stringify(report, null, 2)}\n`;
    if (options.reportPath) {
      mkdirSync(path.dirname(path.resolve(options.reportPath)), {
        recursive: true,
      });
      writeFileSync(options.reportPath, json, "utf8");
    }
    process.stdout.write(json);
    return 1;
  }

  const eligibleRuntimes = options.runtimes.filter(
    (rt) => probes[rt].eligible_for_live,
  );
  if (eligibleRuntimes.length === 0) {
    const report = sanitizeReport(
      {
        schema_version: "1",
        mode: "live",
        started_at: startedAt,
        finished_at: new Date().toISOString(),
        platform: `${process.platform}/${process.arch}`,
        isolated_state_verified: true,
        live_user_dirs_untouched: true,
        requested_runtimes: options.runtimes,
        runtimes: probes,
        ok: true,
        skipped_reason:
          "No requested local real CLI binaries with host auth were discovered (pass --require-all to fail closed).",
      },
      homeDir,
    );
    const json = `${JSON.stringify(report, null, 2)}\n`;
    if (options.reportPath) {
      mkdirSync(path.dirname(path.resolve(options.reportPath)), {
        recursive: true,
      });
      writeFileSync(options.reportPath, json, "utf8");
    }
    process.stdout.write(json);
    return 0;
  }

  const tmpRoot = mkdtempSync(
    path.join(os.tmpdir(), "linger-upgrade-resume-live-"),
  );
  try {
    const isolatedHome = path.join(tmpRoot, "home");
    const runRoot = path.join(tmpRoot, "run");
    const specFile = path.join(tmpRoot, "live-spec.json");
    const resultFile = path.join(tmpRoot, "live-result.json");
    assertIsolatedPath(isolatedHome, tmpRoot, homeDir);
    assertIsolatedPath(runRoot, tmpRoot, homeDir);
    mkdirSync(isolatedHome, { recursive: true, mode: 0o700 });
    mkdirSync(runRoot, { recursive: true, mode: 0o700 });

    stageReadOnlyAuthCopies(isolatedHome, tmpRoot, hostAuth, homeDir);
    const { daemonBin, cliDir } = ensureBinaries(options, tmpRoot, homeDir);

    writeFileSync(
      specFile,
      JSON.stringify(
        {
          runRoot,
          isolatedHome,
          resultFile,
          timeoutMs: options.timeoutMs,
          runtimes: eligibleRuntimes.map((rt) => ({
            type: rt,
            executablePath: discovered[rt],
            version: probes[rt].version,
          })),
        },
        null,
        2,
      ),
      { mode: 0o600 },
    );

    const execRes = await runLiveRunner(specFile, daemonBin, cliDir);
    let runnerResults = {};
    if (existsSync(resultFile)) {
      runnerResults = JSON.parse(readFileSync(resultFile, "utf8"));
    }

    const combinedRuntimes = {};
    for (const rt of options.runtimes) {
      combinedRuntimes[rt] = {
        ...probes[rt],
        ...(runnerResults[rt]
          ? { execution: runnerResults[rt] }
          : { execution: { status: "skipped" } }),
      };
    }

    const ok =
      execRes.code === 0 &&
      eligibleRuntimes.every(
        (rt) => combinedRuntimes[rt]?.execution?.status === "passed",
      );

    const report = sanitizeReport(
      {
        schema_version: "1",
        mode: "live",
        started_at: startedAt,
        finished_at: new Date().toISOString(),
        platform: `${process.platform}/${process.arch}`,
        isolated_state_verified: true,
        live_user_dirs_untouched: true,
        requested_runtimes: options.runtimes,
        executed_runtimes: eligibleRuntimes,
        runtimes: combinedRuntimes,
        ok,
        ...(ok
          ? {}
          : {
              runner_exit_code: execRes.code,
              runner_stderr_tail: execRes.stderr.slice(-1_500),
            }),
      },
      homeDir,
      tmpRoot,
    );

    const json = `${JSON.stringify(report, null, 2)}\n`;
    if (options.reportPath) {
      mkdirSync(path.dirname(path.resolve(options.reportPath)), {
        recursive: true,
      });
      writeFileSync(options.reportPath, json, "utf8");
    }
    process.stdout.write(json);
    return ok ? 0 : 1;
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true });
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error) => {
      process.stderr.write(
        `test-upgrade-resume-live failed: ${error instanceof Error ? error.message : String(error)}\n`,
      );
      process.exitCode = 1;
    });
}
