#!/usr/bin/env node

import { execFile as execFileCallback } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import {
  cp,
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  rm,
  symlink,
  unlink,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs, promisify } from "node:util";

import {
  collectLiveHealthProbes,
  DEFAULT_HEALTH_POLICY,
  evaluateHealthProbes,
  EXIT_CODES,
  writeJsonAtomic,
} from "../canary/self-upgrade.mjs";

const execFileAsync = promisify(execFileCallback);

export { EXIT_CODES };

export const RUNTIME_STATE_SCHEMA_VERSION = 1;
export const UPGRADE_TIERS = Object.freeze([
  "none",
  "web_only",
  "node_services",
  "teamhub",
  "daemon",
  "full",
]);

export const DEFAULT_RUNTIME_HEALTH_POLICY = Object.freeze({
  ...DEFAULT_HEALTH_POLICY,
  require_web_ok: true,
});

const SHA_HEX_RE = /^[0-9a-f]{7,40}$/i;
const MAX_HISTORY_ENTRIES = 50;
const DEFAULT_VERIFY_TIMEOUT_MS = 45_000;
const DEFAULT_VERIFY_POLL_MS = 1_000;
const DEFAULT_DAEMON_DRAIN_TIMEOUT_MS = 120_000;
const DEFAULT_DAEMON_DRAIN_POLL_MS = 1_000;
const DEFAULT_KEEP_RELEASES = 5;

function collapseWhitespace(value) {
  return String(value ?? "")
    .trim()
    .replace(/\s+/g, " ");
}

function shortSha(sha) {
  return String(sha ?? "").slice(0, 12);
}

function defaultRuntimeDir() {
  return path.join(os.homedir(), ".lingerx", "runtime");
}

function defaultStateFile(runtimeDir = defaultRuntimeDir()) {
  return path.join(runtimeDir, "upgrade-state.json");
}

function defaultLockFile(runtimeDir = defaultRuntimeDir()) {
  return path.join(runtimeDir, "upgrade.lock");
}

function computeCanonicalFindingId({
  source,
  owner_role,
  title,
  repro_command,
}) {
  const canonical = [
    collapseWhitespace(source).toLowerCase(),
    collapseWhitespace(owner_role).toLowerCase(),
    collapseWhitespace(title).toLowerCase(),
    collapseWhitespace(repro_command),
  ];
  return createHash("sha256")
    .update(JSON.stringify(canonical))
    .digest("hex")
    .slice(0, 16);
}

function normalizeIsoTimestamp(value, nowFn = () => new Date()) {
  if (value === undefined || value === null || value === "") {
    return nowFn().toISOString();
  }
  const trimmed = String(value).trim();
  if (Number.isNaN(Date.parse(trimmed))) {
    throw new TypeError(`Invalid ISO-8601 timestamp: ${String(value)}`);
  }
  return trimmed;
}

/**
 * Classifies a list of repo-relative changed file paths between two commits
 * into the minimal safe rolling-upgrade tier and ordered cutover plan.
 */
export function classifyChangedFiles(changedFiles) {
  const normalized = [
    ...new Set(
      (Array.isArray(changedFiles) ? changedFiles : [])
        .map((file) =>
          String(file ?? "")
            .trim()
            .replace(/\\/g, "/"),
        )
        .filter((file) => file.length > 0),
    ),
  ].sort();

  let needsPnpmInstall = false;
  let needsContractsCheck = false;
  let migrationsChanged = false;
  let web = false;
  let nodeServices = false;
  let teamhub = false;
  let daemon = false;

  for (const file of normalized) {
    if (
      file === "pnpm-lock.yaml" ||
      file === "pnpm-workspace.yaml" ||
      file === "package.json" ||
      file.endsWith("/package.json")
    ) {
      needsPnpmInstall = true;
      if (file === "pnpm-lock.yaml" || file === "pnpm-workspace.yaml") {
        web = true;
        nodeServices = true;
      }
    }

    if (file.startsWith("contracts/")) {
      needsContractsCheck = true;
      if (file.startsWith("contracts/generated/typescript/")) {
        web = true;
        nodeServices = true;
      }
      if (file.startsWith("contracts/generated/go/")) {
        teamhub = true;
        daemon = true;
      }
    }

    if (file.startsWith("apps/web/")) {
      web = true;
    } else if (file.startsWith("apps/node-services/")) {
      nodeServices = true;
    } else if (file.startsWith("apps/teamhub/")) {
      teamhub = true;
      if (file.startsWith("apps/teamhub/migrations/")) {
        migrationsChanged = true;
      }
    } else if (file.startsWith("apps/computer/local-daemon/")) {
      daemon = true;
    } else if (
      file.startsWith("packages/ui/") ||
      file.startsWith("packages/design-tokens/")
    ) {
      web = true;
    } else if (
      file.startsWith("packages/wire-contracts/") ||
      file.startsWith("packages/service-kit/")
    ) {
      web = true;
      nodeServices = true;
    } else if (file.startsWith("packages/")) {
      nodeServices = true;
    } else if (file === "go.mod" || file === "go.sum") {
      teamhub = true;
      daemon = true;
    }
  }

  let tier;
  if (!web && !nodeServices && !teamhub && !daemon) {
    tier = "none";
  } else if (web && !nodeServices && !teamhub && !daemon) {
    tier = "web_only";
  } else if (nodeServices && !teamhub && !daemon) {
    tier = "node_services";
  } else if (teamhub && !daemon) {
    tier = "teamhub";
  } else if (daemon && !teamhub && !nodeServices) {
    tier = "daemon";
  } else {
    tier = "full";
  }

  const orderedSteps = [];
  if (needsPnpmInstall) {
    orderedSteps.push("pnpm_install");
  }
  if (teamhub) {
    orderedSteps.push("prebuild_teamhub");
  }
  if (nodeServices) {
    orderedSteps.push("prebuild_node_services");
  }
  if (web) {
    orderedSteps.push("prebuild_web");
  }
  if (daemon) {
    orderedSteps.push("prebuild_daemon");
  }

  if (migrationsChanged) {
    orderedSteps.push("backup_database");
  }

  if (teamhub) {
    // Always stop node-services while TeamHub is still alive so active Runs
    // gracefully requeue via SIGTERM drain instead of failing.
    orderedSteps.push("stop_node_services_for_requeue");
    if (migrationsChanged) {
      orderedSteps.push("run_database_migrations");
    }
    orderedSteps.push("swap_and_restart_teamhub");
    orderedSteps.push("wait_teamhub_healthz");
    if (nodeServices) {
      orderedSteps.push("swap_node_services");
    }
    orderedSteps.push("start_node_services");
  } else if (nodeServices) {
    orderedSteps.push("swap_and_restart_node_services");
  }

  if (web) {
    orderedSteps.push("swap_and_hot_reload_web");
  }

  if (daemon) {
    orderedSteps.push("engage_daemon_drain_fence");
    orderedSteps.push("wait_daemon_idle");
    orderedSteps.push("swap_and_restart_daemon");
  }

  if (tier !== "none") {
    orderedSteps.push("verify_live_health");
  }

  return {
    changed_files_count: normalized.length,
    tier,
    needs_pnpm_install: needsPnpmInstall,
    needs_contracts_check: needsContractsCheck,
    migrations_changed: migrationsChanged,
    services: {
      web,
      node_services: nodeServices,
      teamhub,
      daemon,
    },
    ordered_steps: orderedSteps,
  };
}

/**
 * Enforces the strict separation between the read-only runtime worktree and
 * isolated worker development worktrees.
 */
export function guardReadOnlyRuntimeWorktree({
  branch,
  statusPorcelain,
  expectedBranch = "main",
}) {
  const trimmedBranch = String(branch ?? "").trim();
  const trimmedStatus = String(statusPorcelain ?? "").trim();
  if (!trimmedBranch || trimmedBranch === "HEAD") {
    return {
      ok: false,
      reason: "detached_head",
      detail: `Runtime worktree is on detached HEAD; expected branch "${expectedBranch}".`,
    };
  }
  if (trimmedBranch !== expectedBranch) {
    return {
      ok: false,
      reason: "wrong_branch",
      detail: `Runtime worktree is on branch "${trimmedBranch}", expected read-only "${expectedBranch}".`,
    };
  }
  if (trimmedStatus.length > 0) {
    const firstLine = trimmedStatus.split(/\r?\n/)[0];
    return {
      ok: false,
      reason: "dirty_worktree",
      detail: `Runtime worktree has uncommitted or untracked changes (e.g. "${firstLine}"). Never edit the runtime worktree directly; develop in an isolated worker worktree.`,
    };
  }
  return { ok: true, reason: "clean_runtime_worktree" };
}

/**
 * Builds a canonical schema_version: 1 P0 canary-rollback Finding matching
 * evolution/intake/finding-schema.mjs for ingestion via ingest-findings.mjs.
 */
export function buildRuntimeRollbackFinding({
  fromSha,
  toSha,
  tier = "full",
  failedProbes = [],
  reason = "health_probe_failed",
  measuredAt,
  worktreePath,
  evidencePaths = [],
}) {
  const from = shortSha(fromSha || "unknown");
  const to = shortSha(toSha || "unknown");
  const probeNames = [
    ...new Set(
      (Array.isArray(failedProbes) ? failedProbes : [])
        .map((name) => collapseWhitespace(name))
        .filter((name) => name.length > 0),
    ),
  ].sort();

  const title = `Runtime rolling upgrade rollback: ${from} -> ${to} (${tier})`;
  const reproCommand = `node evolution/runtime/rolling-upgrade.mjs plan --worktree ${worktreePath || "<runtime-worktree>"} --from-sha ${to} --to-sha ${from}`;
  const probeText =
    probeNames.length > 0 ? probeNames.join(", ") : collapseWhitespace(reason);
  const summary = `External runtime rolling upgrade from ${from} to ${to} (tier=${tier}) rolled back automatically (${collapseWhitespace(reason)}). Failing checks: ${probeText}.`;

  const createdAt = normalizeIsoTimestamp(measuredAt);
  const finding = {
    schema_version: 1,
    id: computeCanonicalFindingId({
      source: "canary-rollback",
      owner_role: "evolver",
      title,
      repro_command: reproCommand,
    }),
    source: "canary-rollback",
    severity: "p0",
    autonomy_tier: "green",
    title,
    summary,
    owner_role: "evolver",
    repro_command: reproCommand,
    evidence_paths: [
      ...new Set(
        (Array.isArray(evidencePaths) ? evidencePaths : [])
          .map((item) => String(item ?? "").trim())
          .filter((item) => item.length > 0),
      ),
    ],
    estimated_score_impact: 10,
    upstream_touch_risk: "low",
    created_at: createdAt,
  };
  return finding;
}

export function createInitialRuntimeState(options = {}) {
  const now = normalizeIsoTimestamp(options.now);
  return {
    schema_version: RUNTIME_STATE_SCHEMA_VERSION,
    worktree_path: options.worktreePath ?? null,
    runtime_dir: options.runtimeDir ?? defaultRuntimeDir(),
    branch: options.branch ?? "main",
    current_sha: options.currentSha ?? null,
    last_known_good_sha: options.lastKnownGoodSha ?? options.currentSha ?? null,
    failed_shas: [],
    last_upgrade: null,
    last_rollback: null,
    updated_at: now,
    history: [],
  };
}

export async function loadRuntimeState(stateFile, defaults = {}) {
  if (!existsSync(stateFile)) {
    return createInitialRuntimeState(defaults);
  }
  const raw = JSON.parse(await readFile(stateFile, "utf8"));
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`Invalid runtime upgrade state file: ${stateFile}`);
  }
  return {
    ...createInitialRuntimeState(defaults),
    ...raw,
    failed_shas: Array.isArray(raw.failed_shas) ? [...raw.failed_shas] : [],
    history: Array.isArray(raw.history)
      ? raw.history.slice(-MAX_HISTORY_ENTRIES)
      : [],
  };
}

export async function saveRuntimeState(stateFile, state) {
  await writeJsonAtomic(stateFile, {
    ...state,
    history: Array.isArray(state.history)
      ? state.history.slice(-MAX_HISTORY_ENTRIES)
      : [],
  });
}

function appendHistory(state, entry) {
  const history = Array.isArray(state.history) ? state.history.slice() : [];
  history.push(entry);
  if (history.length > MAX_HISTORY_ENTRIES) {
    history.splice(0, history.length - MAX_HISTORY_ENTRIES);
  }
  return history;
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

export async function withUpgradeLock(lockFile, fn) {
  await mkdir(path.dirname(lockFile), { recursive: true });
  let handle = null;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      handle = await open(lockFile, "wx", 0o600);
      await handle.writeFile(
        `${JSON.stringify({ pid: process.pid, acquired_at: new Date().toISOString() })}\n`,
        "utf8",
      );
      break;
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
      let existingPid;
      try {
        const parsed = JSON.parse(await readFile(lockFile, "utf8"));
        existingPid = Number(parsed?.pid);
      } catch {
        existingPid = null;
      }
      if (attempt === 0 && (!existingPid || !isPidAlive(existingPid))) {
        await unlink(lockFile).catch(() => undefined);
        continue;
      }
      const lockErr = new Error(
        `Another runtime rolling upgrade is already active (lock=${lockFile}${existingPid ? `, pid=${existingPid}` : ""})`,
      );
      lockErr.code = "UPGRADE_LOCKED";
      throw lockErr;
    }
  }
  try {
    return await fn();
  } finally {
    await handle?.close().catch(() => undefined);
    await unlink(lockFile).catch(() => undefined);
  }
}

export async function swapSymlinkAtomic(targetPath, linkPath) {
  await mkdir(path.dirname(linkPath), { recursive: true });
  const tempLink = `${linkPath}.tmp.${process.pid}.${Date.now()}`;
  await rm(tempLink, { force: true }).catch(() => undefined);
  await symlink(targetPath, tempLink);
  await rename(tempLink, linkPath);
}

export async function defaultExecCmd(file, args, options = {}) {
  const { stdout, stderr } = await execFileAsync(file, args, {
    cwd: options.cwd,
    env: options.env ?? process.env,
    timeout: options.timeoutMs ?? 600_000,
    maxBuffer: 32 * 1024 * 1024,
  });
  return {
    stdout: String(stdout ?? ""),
    stderr: String(stderr ?? ""),
  };
}

export async function reloadStaticWeb({
  webOrigin = "http://127.0.0.1:3000",
  nextRoot,
  artifactId,
  controlToken,
  controlTokenFile,
  fetchImpl = globalThis.fetch,
  timeoutMs = 5_000,
}) {
  let token = controlToken;
  if (!token && controlTokenFile && existsSync(controlTokenFile)) {
    token = (await readFile(controlTokenFile, "utf8")).trim();
  }
  if (!token) {
    return { ok: false, skipped: true, reason: "missing_control_token" };
  }
  const base = webOrigin.replace(/\/+$/, "");
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(`${base}/__internal/reload-static`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-linger-control-token": token,
      },
      body: JSON.stringify({
        root: nextRoot,
        ...(artifactId ? { artifactId } : {}),
      }),
      signal: controller.signal,
    });
    const text = await response.text().catch(() => "");
    let parsed = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = null;
    }
    return {
      ok: response.ok && parsed?.ok === true,
      status: response.status,
      body: parsed ?? text,
    };
  } catch (error) {
    return {
      ok: false,
      status: null,
      error: error instanceof Error ? error.message : String(error),
    };
  } finally {
    clearTimeout(timer);
  }
}

async function readDaemonStatusViaCli({ daemonCli, daemonConfig, execCmd }) {
  const args = ["daemon", "status", "--json"];
  if (daemonConfig) args.push("--config", daemonConfig);
  const { stdout } = await execCmd(daemonCli, args, { timeoutMs: 10_000 });
  return JSON.parse(stdout);
}

/**
 * Engages the Local Computer Daemon's reversible update drain fence and waits
 * for active operations and model invocations to settle cleanly before restart.
 */
export async function drainDaemonForUpgrade({
  daemonCli = "linger-computer",
  daemonConfig,
  reason = "update_install",
  timeoutMs = DEFAULT_DAEMON_DRAIN_TIMEOUT_MS,
  pollIntervalMs = DEFAULT_DAEMON_DRAIN_POLL_MS,
  execCmd = defaultExecCmd,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now = () => Date.now(),
}) {
  const enterArgs = [
    "daemon",
    "drain",
    "--enter",
    "--reason",
    reason,
    "--json",
  ];
  if (daemonConfig) enterArgs.push("--config", daemonConfig);
  let engaged = false;
  try {
    await execCmd(daemonCli, enterArgs, { timeoutMs: 10_000 });
    engaged = true;
  } catch (error) {
    return {
      engaged: false,
      drained: false,
      timed_out: false,
      remaining_operations: null,
      error: error instanceof Error ? error.message : String(error),
      release: async () => undefined,
    };
  }

  const release = async () => {
    if (!engaged) return;
    engaged = false;
    const exitArgs = ["daemon", "drain", "--exit", "--json"];
    if (daemonConfig) exitArgs.push("--config", daemonConfig);
    await execCmd(daemonCli, exitArgs, { timeoutMs: 10_000 }).catch(
      () => undefined,
    );
  };

  const deadline = now() + Math.max(0, timeoutMs);
  let remaining = null;
  for (;;) {
    try {
      const report = await readDaemonStatusViaCli({
        daemonCli,
        daemonConfig,
        execCmd,
      });
      const daemonObj = report?.daemon ?? report ?? {};
      const ops = Number(daemonObj.active_operations ?? 0);
      const invokes = Number(daemonObj.active_model_invokes ?? 0);
      remaining =
        (Number.isFinite(ops) ? ops : 0) +
        (Number.isFinite(invokes) ? invokes : 0);
      if (remaining === 0) {
        return {
          engaged: true,
          drained: true,
          timed_out: false,
          remaining_operations: 0,
          release,
        };
      }
    } catch {
      // Status poll error while draining; keep retrying until deadline.
    }
    if (now() >= deadline) {
      return {
        engaged: true,
        drained: false,
        timed_out: true,
        remaining_operations: remaining,
        release,
      };
    }
    await sleep(Math.min(pollIntervalMs, Math.max(10, deadline - now())));
  }
}

async function probeHttpUrl(url, fetchImpl, timeoutMs = 5_000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const startedAt = Date.now();
  try {
    const response = await fetchImpl(url, {
      method: "GET",
      signal: controller.signal,
    });
    return {
      url,
      status: response.status,
      ok: response.status >= 200 && response.status <= 299,
      latency_ms: Date.now() - startedAt,
    };
  } catch (error) {
    return {
      url,
      status: null,
      ok: false,
      latency_ms: Date.now() - startedAt,
      error: error instanceof Error ? error.message : String(error),
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function waitForRuntimeHealthy({
  healthzUrl = "http://127.0.0.1:8080/healthz",
  readyzUrl = "http://127.0.0.1:4319/readyz",
  webHealthzUrl = "http://127.0.0.1:3000/healthz",
  requireWeb = true,
  daemonStatusFile,
  daemonStatusUrl,
  daemonCli,
  daemonConfig,
  policy = DEFAULT_RUNTIME_HEALTH_POLICY,
  timeoutMs = DEFAULT_VERIFY_TIMEOUT_MS,
  pollIntervalMs = DEFAULT_VERIFY_POLL_MS,
  probeTimeoutMs = 5_000,
  fetchImpl = globalThis.fetch,
  execCmd = defaultExecCmd,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now = () => Date.now(),
}) {
  const startedAt = now();
  const deadline = startedAt + Math.max(0, timeoutMs);

  for (;;) {
    let daemon = null;
    if (!daemonStatusFile && !daemonStatusUrl && daemonCli) {
      try {
        const report = await readDaemonStatusViaCli({
          daemonCli,
          daemonConfig,
          execCmd,
        });
        daemon = report?.daemon ?? report;
      } catch (error) {
        daemon = {
          gateway_state: "disconnected",
          error: error instanceof Error ? error.message : String(error),
        };
      }
    }

    const baseProbes = await collectLiveHealthProbes({
      healthzUrl,
      readyzUrl,
      ...(daemonStatusFile ? { daemonStatusFile } : {}),
      ...(daemonStatusUrl ? { daemonStatusUrl } : {}),
      crashCount: 0,
      startupLatencyMs: now() - startedAt,
      timeoutMs: probeTimeoutMs,
      fetchImpl,
    });
    if (daemon) {
      baseProbes.daemon = daemon;
    }

    const endpoints = [];
    if (requireWeb && webHealthzUrl) {
      const webProbe = await probeHttpUrl(
        webHealthzUrl,
        fetchImpl,
        probeTimeoutMs,
      );
      endpoints.push({ name: "web_healthz", ...webProbe });
    }
    const probes = {
      ...baseProbes,
      ...(endpoints.length > 0 ? { endpoints } : {}),
    };
    const evaluation = evaluateHealthProbes(probes, policy);

    if (evaluation.ok) {
      return {
        ok: true,
        elapsed_ms: now() - startedAt,
        probes,
        evaluation,
      };
    }
    if (now() >= deadline) {
      return {
        ok: false,
        elapsed_ms: now() - startedAt,
        probes,
        evaluation,
      };
    }
    await sleep(Math.min(pollIntervalMs, Math.max(10, deadline - now())));
  }
}

async function restartLaunchdService({
  label,
  uid = typeof process.getuid === "function" ? process.getuid() : 501,
  execCmd,
}) {
  await execCmd("launchctl", ["kickstart", "-k", `gui/${uid}/${label}`], {
    timeoutMs: 30_000,
  });
}

async function stopLaunchdService({
  label,
  uid = typeof process.getuid === "function" ? process.getuid() : 501,
  execCmd,
}) {
  await execCmd("launchctl", ["kill", "SIGTERM", `gui/${uid}/${label}`], {
    timeoutMs: 15_000,
  }).catch(() => undefined);
}

async function pruneOldReleases(releasesDir, keepShas, keepCount) {
  if (!existsSync(releasesDir)) return [];
  const entries = await readdir(releasesDir, { withFileTypes: true });
  const dirs = entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .filter((name) => !keepShas.has(name));
  if (dirs.length <= keepCount) return [];
  const toRemove = dirs.slice(0, dirs.length - keepCount);
  for (const name of toRemove) {
    await rm(path.join(releasesDir, name), {
      recursive: true,
      force: true,
    }).catch(() => undefined);
  }
  return toRemove;
}

async function createServiceOps(options) {
  if (options.serviceOps) return options.serviceOps;
  const execCmd = options.execCmd ?? defaultExecCmd;
  const labelPrefix = options.labelPrefix ?? "com.lingerx.runtime";
  const daemonLabel =
    options.daemonServiceLabel ?? "com.lingerx.computer-daemon";
  const daemonCli = options.daemonCli ?? "linger-computer";
  const daemonConfig = options.daemonConfig;
  const uid =
    options.uid ??
    (typeof process.getuid === "function" ? process.getuid() : 501);
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;

  return {
    stopNodeServices: async () => {
      await stopLaunchdService({
        label: `${labelPrefix}.node-services`,
        uid,
        execCmd,
      });
    },
    startNodeServices: async () => {
      await restartLaunchdService({
        label: `${labelPrefix}.node-services`,
        uid,
        execCmd,
      });
    },
    restartNodeServices: async () => {
      await restartLaunchdService({
        label: `${labelPrefix}.node-services`,
        uid,
        execCmd,
      });
    },
    restartTeamhub: async () => {
      await restartLaunchdService({
        label: `${labelPrefix}.teamhub`,
        uid,
        execCmd,
      });
    },
    reloadWeb: async ({ webDistDir, sha }) => {
      const reloaded = await reloadStaticWeb({
        webOrigin: options.webOrigin ?? "http://127.0.0.1:3000",
        nextRoot: webDistDir,
        artifactId: shortSha(sha),
        controlToken: options.webControlToken,
        controlTokenFile:
          options.webControlTokenFile ??
          path.join(options.runtimeDir, "web-control.token"),
        fetchImpl,
      });
      if (!reloaded.ok) {
        await restartLaunchdService({
          label: `${labelPrefix}.web`,
          uid,
          execCmd,
        });
      }
      return reloaded;
    },
    restartDaemon: async () => {
      const args = ["service", "restart", "--label", daemonLabel, "--json"];
      if (daemonConfig) args.push("--config", daemonConfig);
      try {
        await execCmd(daemonCli, args, { timeoutMs: 30_000 });
      } catch {
        await restartLaunchdService({ label: daemonLabel, uid, execCmd });
      }
    },
    backupDatabase: async ({ backupFile }) => {
      await mkdir(path.dirname(backupFile), { recursive: true });
      const dbUrl = options.databaseUrl ?? process.env.TEAMHUB_DATABASE_URL;
      if (!dbUrl) {
        throw new Error(
          "TEAMHUB_DATABASE_URL (or --database-url) is required to back up PostgreSQL before migrations",
        );
      }
      await execCmd(
        "pg_dump",
        ["--format=custom", "--file", backupFile, dbUrl],
        {
          timeoutMs: 120_000,
        },
      );
    },
    runMigrations: async ({ migrateBin, worktreePath }) => {
      if (migrateBin && existsSync(migrateBin)) {
        await execCmd(migrateBin, [], {
          cwd: worktreePath,
          timeoutMs: 120_000,
        });
      } else {
        await execCmd("make", ["-C", "apps/teamhub", "dev-migrate"], {
          cwd: worktreePath,
          timeoutMs: 120_000,
        });
      }
    },
  };
}

async function prebuildArtifacts({ worktreePath, releaseDir, plan, execCmd }) {
  const binDir = path.join(releaseDir, "bin");
  await mkdir(binDir, { recursive: true });
  const built = {};

  if (plan.needs_pnpm_install) {
    await execCmd(
      "pnpm",
      ["install", "--frozen-lockfile", "--prefer-offline"],
      {
        cwd: worktreePath,
        timeoutMs: 300_000,
      },
    );
  }

  if (plan.services.teamhub) {
    const teamhubBin = path.join(binDir, "teamhub");
    const migrateBin = path.join(binDir, "teamhub-migrate");
    await execCmd("go", ["build", "-o", teamhubBin, "./cmd/teamhub"], {
      cwd: path.join(worktreePath, "apps/teamhub"),
      timeoutMs: 300_000,
    });
    await execCmd("go", ["build", "-o", migrateBin, "./cmd/migrate"], {
      cwd: path.join(worktreePath, "apps/teamhub"),
      timeoutMs: 300_000,
    });
    built.teamhubBin = teamhubBin;
    built.migrateBin = migrateBin;
  }

  if (plan.services.node_services) {
    await execCmd("pnpm", ["--filter", "@linger/node-services", "build"], {
      cwd: worktreePath,
      timeoutMs: 300_000,
    });
    const dest = path.join(releaseDir, "node-services-dist");
    await rm(dest, { recursive: true, force: true });
    await cp(path.join(worktreePath, "apps/node-services/dist"), dest, {
      recursive: true,
    });
    built.nodeServicesDist = dest;
  }

  if (plan.services.web) {
    await execCmd("pnpm", ["--filter", "@linger/web", "build"], {
      cwd: worktreePath,
      timeoutMs: 300_000,
    });
    const dest = path.join(releaseDir, "web-dist");
    await rm(dest, { recursive: true, force: true });
    await cp(path.join(worktreePath, "apps/web/dist"), dest, {
      recursive: true,
    });
    built.webDist = dest;
  }

  if (plan.services.daemon) {
    const daemonBin = path.join(binDir, "linger-computer-daemon");
    const cliBin = path.join(binDir, "linger-computer");
    await execCmd(
      "go",
      ["build", "-o", daemonBin, "./cmd/linger-computer-daemon"],
      {
        cwd: path.join(worktreePath, "apps/computer/local-daemon"),
        timeoutMs: 300_000,
      },
    );
    await execCmd("go", ["build", "-o", cliBin, "./cmd/linger-computer"], {
      cwd: path.join(worktreePath, "apps/computer/local-daemon"),
      timeoutMs: 300_000,
    });
    built.daemonBin = daemonBin;
    built.cliBin = cliBin;
  }

  return built;
}

async function activateSymlinks({ currentDir, releaseDir, services }) {
  await mkdir(path.join(currentDir, "bin"), { recursive: true });
  if (services.teamhub) {
    const bin = path.join(releaseDir, "bin", "teamhub");
    if (existsSync(bin)) {
      await swapSymlinkAtomic(bin, path.join(currentDir, "bin", "teamhub"));
    }
  }
  if (services.node_services) {
    const dist = path.join(releaseDir, "node-services-dist");
    if (existsSync(dist)) {
      await swapSymlinkAtomic(
        dist,
        path.join(currentDir, "node-services-dist"),
      );
    }
  }
  if (services.web) {
    const dist = path.join(releaseDir, "web-dist");
    if (existsSync(dist)) {
      await swapSymlinkAtomic(dist, path.join(currentDir, "web-dist"));
    }
  }
  if (services.daemon) {
    const daemonBin = path.join(releaseDir, "bin", "linger-computer-daemon");
    const cliBin = path.join(releaseDir, "bin", "linger-computer");
    if (existsSync(daemonBin)) {
      await swapSymlinkAtomic(
        daemonBin,
        path.join(currentDir, "bin", "linger-computer-daemon"),
      );
    }
    if (existsSync(cliBin)) {
      await swapSymlinkAtomic(
        cliBin,
        path.join(currentDir, "bin", "linger-computer"),
      );
    }
  }
}

async function applyTieredCutover({
  plan,
  targetSha,
  worktreePath,
  runtimeDir,
  releaseDir,
  built,
  serviceOps,
  options,
}) {
  const currentDir = path.join(runtimeDir, "current");
  const executed = [];
  let backupFile = null;
  let daemonDrain = null;

  try {
    if (plan.migrations_changed) {
      const stamp = normalizeIsoTimestamp(options.now).replace(/[:.]/g, "-");
      backupFile = path.join(
        runtimeDir,
        "backups",
        `pg-${stamp}-${shortSha(targetSha)}.dump`,
      );
      await serviceOps.backupDatabase({ backupFile, targetSha });
      executed.push("backup_database");
    }

    if (plan.services.teamhub) {
      await serviceOps.stopNodeServices();
      executed.push("stop_node_services_for_requeue");
      if (plan.migrations_changed) {
        await serviceOps.runMigrations({
          migrateBin: built.migrateBin,
          worktreePath,
        });
        executed.push("run_database_migrations");
      }
      await activateSymlinks({
        currentDir,
        releaseDir,
        services: { teamhub: true },
      });
      await serviceOps.restartTeamhub();
      executed.push("swap_and_restart_teamhub");

      // Wait for TeamHub /healthz before starting node-services.
      const teamhubReady = await waitForRuntimeHealthy({
        healthzUrl: options.healthzUrl ?? "http://127.0.0.1:8080/healthz",
        readyzUrl: options.readyzUrl ?? "http://127.0.0.1:4319/readyz",
        requireWeb: false,
        policy: {
          require_healthz_ok: true,
          require_readyz_ok: false,
          required_gateway_state: null,
          max_crash_count: 0,
          max_startup_latency_ms: 60_000,
        },
        timeoutMs: options.teamhubReadyTimeoutMs ?? 30_000,
        pollIntervalMs: options.verifyPollMs ?? 500,
        fetchImpl: options.fetchImpl ?? globalThis.fetch,
        execCmd: options.execCmd ?? defaultExecCmd,
        sleep: options.sleep,
        now: options.nowMs,
      });
      if (!teamhubReady.ok) {
        const err = new Error("TeamHub failed /healthz check after restart");
        err.failedProbes = teamhubReady.evaluation?.failed_probes ?? [
          "healthz",
        ];
        throw err;
      }
      executed.push("wait_teamhub_healthz");

      if (plan.services.node_services) {
        await activateSymlinks({
          currentDir,
          releaseDir,
          services: { node_services: true },
        });
        executed.push("swap_node_services");
      }
      await serviceOps.startNodeServices();
      executed.push("start_node_services");
    } else if (plan.services.node_services) {
      await activateSymlinks({
        currentDir,
        releaseDir,
        services: { node_services: true },
      });
      await serviceOps.restartNodeServices();
      executed.push("swap_and_restart_node_services");
    }

    if (plan.services.web) {
      await activateSymlinks({
        currentDir,
        releaseDir,
        services: { web: true },
      });
      await serviceOps.reloadWeb({
        webDistDir: built.webDist ?? path.join(releaseDir, "web-dist"),
        sha: targetSha,
      });
      executed.push("swap_and_hot_reload_web");
    }

    if (plan.services.daemon) {
      daemonDrain = await drainDaemonForUpgrade({
        daemonCli: options.daemonCli ?? "linger-computer",
        daemonConfig: options.daemonConfig,
        reason: "update_install",
        timeoutMs:
          options.daemonDrainTimeoutMs ?? DEFAULT_DAEMON_DRAIN_TIMEOUT_MS,
        pollIntervalMs:
          options.daemonDrainPollMs ?? DEFAULT_DAEMON_DRAIN_POLL_MS,
        execCmd: options.execCmd ?? defaultExecCmd,
        sleep: options.sleep,
        now: options.nowMs,
      });
      executed.push("engage_daemon_drain_fence");
      executed.push("wait_daemon_idle");
      await activateSymlinks({
        currentDir,
        releaseDir,
        services: { daemon: true },
      });
      await serviceOps.restartDaemon();
      executed.push("swap_and_restart_daemon");
    }

    return { executed, backupFile, daemonDrain };
  } catch (error) {
    await daemonDrain?.release().catch(() => undefined);
    throw error;
  }
}

/**
 * Inspects git changes between current HEAD and remote target without mutating
 * git or running services.
 */
export async function planUpgrade(options) {
  const worktreePath = path.resolve(options.worktreePath);
  const branch = options.branch ?? "main";
  const remote = options.remote ?? "origin";
  const execCmd = options.execCmd ?? defaultExecCmd;

  const currentBranch = (
    await execCmd("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
      cwd: worktreePath,
    })
  ).stdout.trim();
  const statusPorcelain = (
    await execCmd("git", ["status", "--porcelain"], { cwd: worktreePath })
  ).stdout;
  const guard = guardReadOnlyRuntimeWorktree({
    branch: currentBranch,
    statusPorcelain,
    expectedBranch: branch,
  });

  if (options.fetch !== false && !options.toSha) {
    await execCmd("git", ["fetch", "--quiet", remote, branch], {
      cwd: worktreePath,
    });
  }

  const fromSha = (
    options.fromSha ??
    (await execCmd("git", ["rev-parse", "HEAD"], { cwd: worktreePath })).stdout
  ).trim();
  const targetRef = options.toSha ?? `${remote}/${branch}`;
  const toSha = (
    await execCmd("git", ["rev-parse", targetRef], { cwd: worktreePath })
  ).stdout.trim();

  if (fromSha === toSha) {
    return {
      guard,
      from_sha: fromSha,
      to_sha: toSha,
      up_to_date: true,
      plan: classifyChangedFiles([]),
    };
  }

  const diffOut = (
    await execCmd("git", ["diff", "--name-only", `${fromSha}..${toSha}`], {
      cwd: worktreePath,
    })
  ).stdout;
  const changedFiles = diffOut
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  return {
    guard,
    from_sha: fromSha,
    to_sha: toSha,
    up_to_date: false,
    changed_files: changedFiles,
    plan: classifyChangedFiles(changedFiles),
  };
}

/**
 * Executes a guarded, locked, change-aware rolling self-upgrade against a
 * dedicated read-only `main` runtime worktree, with offline prebuilds,
 * live health verification, automatic rollback, and P0 intake finding output.
 */
export async function runUpgradeCycle(options) {
  const worktreePath = path.resolve(options.worktreePath);
  const runtimeDir = path.resolve(options.runtimeDir ?? defaultRuntimeDir());
  const stateFile = path.resolve(
    options.stateFile ?? defaultStateFile(runtimeDir),
  );
  const lockFile = path.resolve(
    options.lockFile ?? defaultLockFile(runtimeDir),
  );
  const branch = options.branch ?? "main";
  const remote = options.remote ?? "origin";
  const dryRun = options.dryRun === true;
  const allowRetryFailed = options.allowRetryFailed === true;
  const execCmd = options.execCmd ?? defaultExecCmd;
  const nowIso = () => normalizeIsoTimestamp(options.now);

  return withUpgradeLock(lockFile, async () => {
    const preview = await planUpgrade({
      worktreePath,
      branch,
      remote,
      fromSha: options.fromSha,
      toSha: options.toSha,
      fetch: options.fetch,
      execCmd,
    });

    if (!preview.guard.ok) {
      return {
        exitCode: EXIT_CODES.REJECTED,
        status: "rejected",
        reason: preview.guard.reason,
        detail: preview.guard.detail,
        guard: preview.guard,
      };
    }

    const state = await loadRuntimeState(stateFile, {
      worktreePath,
      runtimeDir,
      branch,
      currentSha: preview.from_sha,
      lastKnownGoodSha: preview.from_sha,
      now: nowIso(),
    });
    if (!state.last_known_good_sha) {
      state.last_known_good_sha = preview.from_sha;
    }

    if (preview.up_to_date) {
      return {
        exitCode: EXIT_CODES.OK,
        status: "no_op",
        reason: "already_up_to_date",
        from_sha: preview.from_sha,
        to_sha: preview.to_sha,
        plan: preview.plan,
      };
    }

    if (!allowRetryFailed && state.failed_shas.includes(preview.to_sha)) {
      return {
        exitCode: EXIT_CODES.REJECTED,
        status: "rejected",
        reason: "sha_previously_rolled_back",
        from_sha: preview.from_sha,
        to_sha: preview.to_sha,
        plan: preview.plan,
      };
    }

    if (dryRun) {
      return {
        exitCode: EXIT_CODES.OK,
        status: "dry_run",
        from_sha: preview.from_sha,
        to_sha: preview.to_sha,
        plan: preview.plan,
      };
    }

    const fromSha = preview.from_sha;
    const toSha = preview.to_sha;
    const plan = preview.plan;
    const releasesDir = path.join(runtimeDir, "releases");
    const releaseDir = path.join(releasesDir, toSha);
    const lkgReleaseDir = path.join(releasesDir, state.last_known_good_sha);
    const serviceOps = await createServiceOps({ ...options, runtimeDir });
    const prebuildFn = options.prebuildArtifacts ?? prebuildArtifacts;

    // 1. Fast-forward the read-only runtime worktree.
    try {
      await execCmd("git", ["merge", "--ff-only", toSha], {
        cwd: worktreePath,
      });
    } catch (error) {
      return {
        exitCode: EXIT_CODES.REJECTED,
        status: "rejected",
        reason: "non_fast_forward",
        detail: error instanceof Error ? error.message : String(error),
        from_sha: fromSha,
        to_sha: toSha,
      };
    }

    // 2. If tier === "none", zero builds or service restarts are needed.
    if (plan.tier === "none") {
      const ts = nowIso();
      state.current_sha = toSha;
      state.last_known_good_sha = toSha;
      state.failed_shas = state.failed_shas.filter((sha) => sha !== toSha);
      state.last_upgrade = {
        from_sha: fromSha,
        to_sha: toSha,
        tier: plan.tier,
        promoted_at: ts,
      };
      state.updated_at = ts;
      state.history = appendHistory(state, {
        event: "promoted",
        from_sha: fromSha,
        to_sha: toSha,
        tier: plan.tier,
        at: ts,
      });
      await saveRuntimeState(stateFile, state);
      return {
        exitCode: EXIT_CODES.OK,
        status: "promoted",
        from_sha: fromSha,
        to_sha: toSha,
        plan,
        executed_steps: [],
      };
    }

    // 3. Offline prebuild BEFORE touching any running service.
    let built;
    try {
      await mkdir(releaseDir, { recursive: true });
      built = await prebuildFn({
        worktreePath,
        releaseDir,
        plan,
        execCmd,
      });
    } catch (error) {
      await execCmd("git", ["reset", "--hard", fromSha], {
        cwd: worktreePath,
      }).catch(() => undefined);
      await rm(releaseDir, { recursive: true, force: true }).catch(
        () => undefined,
      );
      const ts = nowIso();
      const finding = buildRuntimeRollbackFinding({
        fromSha: toSha,
        toSha: fromSha,
        tier: plan.tier,
        failedProbes: ["prebuild"],
        reason: `prebuild_failed: ${error instanceof Error ? error.message : String(error)}`,
        measuredAt: ts,
        worktreePath,
        evidencePaths: [stateFile],
      });
      if (!state.failed_shas.includes(toSha)) {
        state.failed_shas.push(toSha);
      }
      state.last_rollback = {
        from_sha: toSha,
        to_sha: fromSha,
        tier: plan.tier,
        reason: "prebuild_failed",
        failed_probes: ["prebuild"],
        rolled_back_at: ts,
        finding_id: finding.id,
      };
      state.updated_at = ts;
      state.history = appendHistory(state, {
        event: "prebuild_failed",
        from_sha: fromSha,
        to_sha: toSha,
        tier: plan.tier,
        at: ts,
      });
      await saveRuntimeState(stateFile, state);
      if (options.findingOut) {
        await writeJsonAtomic(options.findingOut, finding);
      }
      return {
        exitCode: EXIT_CODES.ROLLED_BACK,
        status: "rolled_back",
        reason: "prebuild_failed",
        error: error instanceof Error ? error.message : String(error),
        from_sha: fromSha,
        to_sha: toSha,
        plan,
        rollback_finding: finding,
      };
    }

    // 4. Tiered graceful cutover + live health verification.
    let cutoverResult = null;
    let verification = null;
    let cutoverError = null;
    try {
      cutoverResult = await applyTieredCutover({
        plan,
        targetSha: toSha,
        worktreePath,
        runtimeDir,
        releaseDir,
        built,
        serviceOps,
        options,
      });

      const verifyFn = options.verifyHealth ?? waitForRuntimeHealthy;
      verification = await verifyFn({
        healthzUrl: options.healthzUrl ?? "http://127.0.0.1:8080/healthz",
        readyzUrl: options.readyzUrl ?? "http://127.0.0.1:4319/readyz",
        webHealthzUrl: options.webHealthzUrl ?? "http://127.0.0.1:3000/healthz",
        requireWeb: options.requireWeb !== false,
        daemonStatusFile: options.daemonStatusFile,
        daemonStatusUrl: options.daemonStatusUrl,
        daemonCli: options.daemonCli,
        daemonConfig: options.daemonConfig,
        policy: options.healthPolicy ?? DEFAULT_RUNTIME_HEALTH_POLICY,
        timeoutMs: options.verifyTimeoutMs ?? DEFAULT_VERIFY_TIMEOUT_MS,
        pollIntervalMs: options.verifyPollMs ?? DEFAULT_VERIFY_POLL_MS,
        fetchImpl: options.fetchImpl ?? globalThis.fetch,
        execCmd,
        sleep: options.sleep,
        now: options.nowMs,
      });
    } catch (error) {
      cutoverError = error;
    }

    if (!cutoverError && verification?.ok) {
      const ts = nowIso();
      state.current_sha = toSha;
      state.last_known_good_sha = toSha;
      state.failed_shas = state.failed_shas.filter((sha) => sha !== toSha);
      state.last_upgrade = {
        from_sha: fromSha,
        to_sha: toSha,
        tier: plan.tier,
        backup_file: cutoverResult?.backupFile ?? null,
        promoted_at: ts,
      };
      state.updated_at = ts;
      state.history = appendHistory(state, {
        event: "promoted",
        from_sha: fromSha,
        to_sha: toSha,
        tier: plan.tier,
        at: ts,
      });
      await saveRuntimeState(stateFile, state);
      await pruneOldReleases(
        releasesDir,
        new Set([toSha, fromSha]),
        options.keepReleases ?? DEFAULT_KEEP_RELEASES,
      );
      return {
        exitCode: EXIT_CODES.OK,
        status: "promoted",
        from_sha: fromSha,
        to_sha: toSha,
        plan,
        executed_steps: cutoverResult?.executed ?? [],
        backup_file: cutoverResult?.backupFile ?? null,
        verification,
      };
    }

    // 5. Automatic rollback to last_known_good_sha + P0 Finding emission.
    const rollbackTarget = state.last_known_good_sha || fromSha;
    const failedProbes = cutoverError
      ? (cutoverError.failedProbes ?? ["cutover"])
      : (verification?.evaluation?.failed_probes ?? ["health_check"]);
    const failureReason = cutoverError
      ? `cutover_failed: ${cutoverError.message}`
      : "health_probe_failed";

    await execCmd("git", ["reset", "--hard", rollbackTarget], {
      cwd: worktreePath,
    }).catch(() => undefined);

    if (existsSync(lkgReleaseDir)) {
      const currentDir = path.join(runtimeDir, "current");
      if (plan.services.teamhub) {
        await serviceOps.stopNodeServices().catch(() => undefined);
        await activateSymlinks({
          currentDir,
          releaseDir: lkgReleaseDir,
          services: { teamhub: true },
        });
        await serviceOps.restartTeamhub().catch(() => undefined);
        if (plan.services.node_services) {
          await activateSymlinks({
            currentDir,
            releaseDir: lkgReleaseDir,
            services: { node_services: true },
          });
        }
        await serviceOps.startNodeServices().catch(() => undefined);
      } else if (plan.services.node_services) {
        await activateSymlinks({
          currentDir,
          releaseDir: lkgReleaseDir,
          services: { node_services: true },
        });
        await serviceOps.restartNodeServices().catch(() => undefined);
      }
      if (plan.services.web) {
        await activateSymlinks({
          currentDir,
          releaseDir: lkgReleaseDir,
          services: { web: true },
        });
        await serviceOps
          .reloadWeb({
            webDistDir: path.join(lkgReleaseDir, "web-dist"),
            sha: rollbackTarget,
          })
          .catch(() => undefined);
      }
      if (plan.services.daemon) {
        await activateSymlinks({
          currentDir,
          releaseDir: lkgReleaseDir,
          services: { daemon: true },
        });
        await serviceOps.restartDaemon().catch(() => undefined);
      }
    }

    const ts = nowIso();
    const finding = buildRuntimeRollbackFinding({
      fromSha: toSha,
      toSha: rollbackTarget,
      tier: plan.tier,
      failedProbes,
      reason: failureReason,
      measuredAt: ts,
      worktreePath,
      evidencePaths: [
        stateFile,
        ...(cutoverResult?.backupFile ? [cutoverResult.backupFile] : []),
      ],
    });
    state.current_sha = rollbackTarget;
    if (!state.failed_shas.includes(toSha)) {
      state.failed_shas.push(toSha);
    }
    state.last_rollback = {
      from_sha: toSha,
      to_sha: rollbackTarget,
      tier: plan.tier,
      reason: failureReason,
      failed_probes: failedProbes,
      rolled_back_at: ts,
      finding_id: finding.id,
    };
    state.updated_at = ts;
    state.history = appendHistory(state, {
      event: "rolled_back",
      from_sha: toSha,
      to_sha: rollbackTarget,
      tier: plan.tier,
      failed_probes: failedProbes,
      at: ts,
    });
    await saveRuntimeState(stateFile, state);
    if (options.findingOut) {
      await writeJsonAtomic(options.findingOut, finding);
    }
    if (options.ingestRepo && options.findingOut) {
      const ingestScript = fileURLToPath(
        new URL("../intake/ingest-findings.mjs", import.meta.url),
      );
      await execCmd(
        process.execPath,
        [
          ingestScript,
          "--input",
          options.findingOut,
          "--repo",
          options.ingestRepo,
          "--comment-on-repeat",
        ],
        { cwd: worktreePath, timeoutMs: 30_000 },
      ).catch(() => undefined);
    }

    return {
      exitCode: EXIT_CODES.ROLLED_BACK,
      status: "rolled_back",
      reason: failureReason,
      from_sha: toSha,
      to_sha: rollbackTarget,
      plan,
      failed_probes: failedProbes,
      verification,
      rollback_finding: finding,
    };
  });
}

export async function runManualRollback(options) {
  const worktreePath = path.resolve(options.worktreePath);
  const runtimeDir = path.resolve(options.runtimeDir ?? defaultRuntimeDir());
  const stateFile = path.resolve(
    options.stateFile ?? defaultStateFile(runtimeDir),
  );
  const lockFile = path.resolve(
    options.lockFile ?? defaultLockFile(runtimeDir),
  );
  const execCmd = options.execCmd ?? defaultExecCmd;
  const nowIso = () => normalizeIsoTimestamp(options.now);

  return withUpgradeLock(lockFile, async () => {
    const state = await loadRuntimeState(stateFile, {
      worktreePath,
      runtimeDir,
      now: nowIso(),
    });
    const currentSha = (
      await execCmd("git", ["rev-parse", "HEAD"], { cwd: worktreePath })
    ).stdout.trim();
    const targetSha = (
      options.targetSha ??
      state.last_known_good_sha ??
      ""
    ).trim();
    if (!targetSha || !SHA_HEX_RE.test(targetSha)) {
      return {
        exitCode: EXIT_CODES.REJECTED,
        status: "rejected",
        reason: "missing_rollback_target",
      };
    }

    const releaseDir = path.join(runtimeDir, "releases", targetSha);
    if (!options.dryRun) {
      await execCmd("git", ["reset", "--hard", targetSha], {
        cwd: worktreePath,
      });
      if (existsSync(releaseDir)) {
        const currentDir = path.join(runtimeDir, "current");
        const serviceOps = await createServiceOps({ ...options, runtimeDir });
        await serviceOps.stopNodeServices().catch(() => undefined);
        await activateSymlinks({
          currentDir,
          releaseDir,
          services: {
            teamhub: true,
            node_services: true,
            web: true,
            daemon: true,
          },
        });
        await serviceOps.restartTeamhub().catch(() => undefined);
        await serviceOps.startNodeServices().catch(() => undefined);
        await serviceOps
          .reloadWeb({
            webDistDir: path.join(releaseDir, "web-dist"),
            sha: targetSha,
          })
          .catch(() => undefined);
        await serviceOps.restartDaemon().catch(() => undefined);
      }
    }

    const ts = nowIso();
    const reason = options.reason ?? "operator_rollback";
    const finding = buildRuntimeRollbackFinding({
      fromSha: currentSha,
      toSha: targetSha,
      tier: "full",
      failedProbes: [],
      reason,
      measuredAt: ts,
      worktreePath,
      evidencePaths: [stateFile],
    });
    if (!options.dryRun) {
      state.current_sha = targetSha;
      if (currentSha !== targetSha && !state.failed_shas.includes(currentSha)) {
        state.failed_shas.push(currentSha);
      }
      state.last_rollback = {
        from_sha: currentSha,
        to_sha: targetSha,
        tier: "full",
        reason,
        failed_probes: [],
        rolled_back_at: ts,
        finding_id: finding.id,
      };
      state.updated_at = ts;
      state.history = appendHistory(state, {
        event: "operator_rollback",
        from_sha: currentSha,
        to_sha: targetSha,
        reason,
        at: ts,
      });
      await saveRuntimeState(stateFile, state);
    }
    if (options.findingOut) {
      await writeJsonAtomic(options.findingOut, finding);
    }
    return {
      exitCode: EXIT_CODES.OK,
      status: options.dryRun ? "dry_run_rollback" : "rolled_back",
      from_sha: currentSha,
      to_sha: targetSha,
      reason,
      rollback_finding: finding,
    };
  });
}

function usageText() {
  return `Usage:
  node evolution/runtime/rolling-upgrade.mjs <plan|upgrade|rollback|status> [options]

Options:
  --worktree <path>               Read-only main runtime worktree (required for plan/upgrade/rollback)
  --runtime-dir <path>            Runtime state & staged releases directory (default: ~/.lingerx/runtime)
  --state-file <path>             Upgrade state JSON file (default: <runtime-dir>/upgrade-state.json)
  --branch <name>                 Expected runtime branch (default: main)
  --remote <name>                 Git remote to fetch (default: origin)
  --from-sha <sha>                Override source commit SHA (plan/upgrade)
  --to-sha <sha>                  Override target commit SHA (plan/upgrade)
  --target-sha <sha>              Target SHA for manual rollback (default: last_known_good_sha)
  --label-prefix <id>             LaunchAgent label prefix (default: com.lingerx.runtime)
  --daemon-service-label <id>     Daemon LaunchAgent label (default: com.lingerx.computer-daemon)
  --daemon-cli <path>             linger-computer CLI executable (default: linger-computer)
  --daemon-config <path>          Optional linger-computer config path
  --daemon-drain-timeout-ms <ms>  Max wait for daemon idle after drain fence (default: 120000)
  --healthz-url <url>             TeamHub health URL (default: http://127.0.0.1:8080/healthz)
  --readyz-url <url>              Node Services ready URL (default: http://127.0.0.1:4319/readyz)
  --web-origin <url>              Web static host origin (default: http://127.0.0.1:3000)
  --web-control-token-file <path> File holding LINGER_WEB_CONTROL_TOKEN
  --database-url <url>            PostgreSQL URL for pre-migration pg_dump
  --verify-timeout-ms <ms>        Health verification window (default: 45000)
  --finding-out <path>            Write P0 canary-rollback Finding JSON on rollback
  --ingest-repo <owner/repo>      Auto-file rollback Finding via evolution/intake/ingest-findings.mjs
  --reason <text>                 Reason for manual rollback
  --no-fetch                      Skip git fetch (use already-fetched refs)
  --allow-retry-failed            Allow retrying a SHA previously recorded in failed_shas
  --dry-run                       Plan without mutating git, symlinks, or services
  -h, --help                      Show this help message
`;
}

function parseOptionalInt(value, flagName) {
  if (value === undefined) return undefined;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 0) {
    throw new RangeError(`${flagName} must be a non-negative integer`);
  }
  return parsed;
}

export async function runCli(
  argv = process.argv.slice(2),
  io = { stdout: process.stdout, stderr: process.stderr },
) {
  if (argv.length === 0 || argv.includes("-h") || argv.includes("--help")) {
    io.stdout.write(usageText());
    return EXIT_CODES.OK;
  }
  const subcommand = argv[0];
  if (!["plan", "upgrade", "rollback", "status"].includes(subcommand)) {
    io.stderr.write(`Unknown subcommand: ${subcommand}\n\n${usageText()}`);
    return EXIT_CODES.ERROR;
  }

  let parsed;
  try {
    parsed = parseArgs({
      args: argv.slice(1),
      allowPositionals: false,
      options: {
        worktree: { type: "string" },
        "runtime-dir": { type: "string" },
        "state-file": { type: "string" },
        branch: { type: "string" },
        remote: { type: "string" },
        "from-sha": { type: "string" },
        "to-sha": { type: "string" },
        "target-sha": { type: "string" },
        "label-prefix": { type: "string" },
        "daemon-service-label": { type: "string" },
        "daemon-cli": { type: "string" },
        "daemon-config": { type: "string" },
        "daemon-drain-timeout-ms": { type: "string" },
        "healthz-url": { type: "string" },
        "readyz-url": { type: "string" },
        "web-origin": { type: "string" },
        "web-control-token-file": { type: "string" },
        "database-url": { type: "string" },
        "verify-timeout-ms": { type: "string" },
        "finding-out": { type: "string" },
        "ingest-repo": { type: "string" },
        reason: { type: "string" },
        "no-fetch": { type: "boolean", default: false },
        "allow-retry-failed": { type: "boolean", default: false },
        "dry-run": { type: "boolean", default: false },
      },
    });
  } catch (error) {
    io.stderr.write(
      `${error instanceof Error ? error.message : String(error)}\n`,
    );
    return EXIT_CODES.ERROR;
  }

  const v = parsed.values;
  const runtimeDir = path.resolve(v["runtime-dir"] ?? defaultRuntimeDir());
  const stateFile = path.resolve(
    v["state-file"] ?? defaultStateFile(runtimeDir),
  );

  try {
    if (subcommand === "status") {
      const state = await loadRuntimeState(stateFile, { runtimeDir });
      const webOrigin = (v["web-origin"] ?? "http://127.0.0.1:3000").replace(
        /\/+$/,
        "",
      );
      const health = await waitForRuntimeHealthy({
        healthzUrl: v["healthz-url"] ?? "http://127.0.0.1:8080/healthz",
        readyzUrl: v["readyz-url"] ?? "http://127.0.0.1:4319/readyz",
        webHealthzUrl: `${webOrigin}/healthz`,
        daemonCli: v["daemon-cli"],
        daemonConfig: v["daemon-config"],
        timeoutMs: 0,
      });
      io.stdout.write(`${JSON.stringify({ state, health }, null, 2)}\n`);
      return health.ok ? EXIT_CODES.OK : EXIT_CODES.ERROR;
    }

    if (!v.worktree) {
      io.stderr.write("--worktree <path> is required\n");
      return EXIT_CODES.ERROR;
    }

    if (subcommand === "plan") {
      const result = await planUpgrade({
        worktreePath: v.worktree,
        branch: v.branch,
        remote: v.remote,
        fromSha: v["from-sha"],
        toSha: v["to-sha"],
        fetch: !v["no-fetch"],
      });
      io.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      return result.guard.ok ? EXIT_CODES.OK : EXIT_CODES.REJECTED;
    }

    if (subcommand === "upgrade") {
      const webOrigin = (v["web-origin"] ?? "http://127.0.0.1:3000").replace(
        /\/+$/,
        "",
      );
      const result = await runUpgradeCycle({
        worktreePath: v.worktree,
        runtimeDir,
        stateFile,
        branch: v.branch,
        remote: v.remote,
        fromSha: v["from-sha"],
        toSha: v["to-sha"],
        fetch: !v["no-fetch"],
        labelPrefix: v["label-prefix"],
        daemonServiceLabel: v["daemon-service-label"],
        daemonCli: v["daemon-cli"],
        daemonConfig: v["daemon-config"],
        daemonDrainTimeoutMs: parseOptionalInt(
          v["daemon-drain-timeout-ms"],
          "--daemon-drain-timeout-ms",
        ),
        healthzUrl: v["healthz-url"],
        readyzUrl: v["readyz-url"],
        webOrigin,
        webHealthzUrl: `${webOrigin}/healthz`,
        webControlTokenFile: v["web-control-token-file"],
        databaseUrl: v["database-url"],
        verifyTimeoutMs: parseOptionalInt(
          v["verify-timeout-ms"],
          "--verify-timeout-ms",
        ),
        findingOut: v["finding-out"],
        ingestRepo: v["ingest-repo"],
        allowRetryFailed: v["allow-retry-failed"],
        dryRun: v["dry-run"],
      });
      io.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      return result.exitCode;
    }

    const result = await runManualRollback({
      worktreePath: v.worktree,
      runtimeDir,
      stateFile,
      targetSha: v["target-sha"],
      labelPrefix: v["label-prefix"],
      daemonServiceLabel: v["daemon-service-label"],
      daemonCli: v["daemon-cli"],
      daemonConfig: v["daemon-config"],
      webOrigin: v["web-origin"],
      webControlTokenFile: v["web-control-token-file"],
      findingOut: v["finding-out"],
      reason: v.reason,
      dryRun: v["dry-run"],
    });
    io.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return result.exitCode;
  } catch (error) {
    io.stderr.write(
      `${JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error), code: error?.code ?? null })}\n`,
    );
    return error?.code === "UPGRADE_LOCKED"
      ? EXIT_CODES.REJECTED
      : EXIT_CODES.ERROR;
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  runCli().then(
    (code) => {
      process.exitCode = code;
    },
    (error) => {
      process.stderr.write(
        `${error instanceof Error ? error.stack : String(error)}\n`,
      );
      process.exitCode = EXIT_CODES.ERROR;
    },
  );
}
