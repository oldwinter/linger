#!/usr/bin/env node

import { execFile as execFileCallback, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs, promisify } from "node:util";

const execFileAsync = promisify(execFileCallback);

export const DEFAULT_LABEL_PREFIX = "com.lingerx.runtime";
export const DEFAULT_DAEMON_LABEL = "com.lingerx.computer-daemon";
export const DEFAULT_UPGRADE_INTERVAL_SECONDS = 180;
export const RUNTIME_SERVICES = Object.freeze([
  "teamhub",
  "node-services",
  "web",
  "upgrader",
]);

const SAFE_LABEL_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const SAFE_ENV_KEYS = Object.freeze([
  "HOME",
  "PATH",
  "LANG",
  "LC_ALL",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_CACHE_HOME",
]);

export function validateLabel(label, fieldName = "label") {
  const value = String(label ?? "");
  if (
    !SAFE_LABEL_RE.test(value) ||
    value.includes("..") ||
    value.includes("/") ||
    value.includes("\\")
  ) {
    throw new TypeError(
      `Invalid ${fieldName}: "${value}" (must match ${SAFE_LABEL_RE.source} with no "..")`,
    );
  }
  return value;
}

export function escapeXml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function defaultRuntimeDir() {
  return path.join(os.homedir(), ".lingerx", "runtime");
}

function defaultLaunchAgentsDir() {
  return path.join(os.homedir(), "Library", "LaunchAgents");
}

function safeEnvironmentMap(sourceEnv = process.env) {
  const env = {};
  for (const key of SAFE_ENV_KEYS) {
    const value = sourceEnv[key];
    if (typeof value === "string" && value.length > 0) {
      env[key] = value;
    }
  }
  if (!env.HOME) env.HOME = os.homedir();
  if (!env.PATH) {
    env.PATH = "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin";
  }
  return env;
}

function renderEnvironmentXml(envMap) {
  const entries = Object.entries(envMap)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(
      ([key, value]) =>
        `    <key>${escapeXml(key)}</key>\n    <string>${escapeXml(value)}</string>`,
    )
    .join("\n");
  return `  <key>EnvironmentVariables</key>\n  <dict>\n${entries}\n  </dict>`;
}

function renderProgramArgumentsXml(args) {
  const items = args
    .map((arg) => `    <string>${escapeXml(arg)}</string>`)
    .join("\n");
  return `  <key>ProgramArguments</key>\n  <array>\n${items}\n  </array>`;
}

/**
 * Renders one secret-free macOS LaunchAgent plist XML document.
 */
export function renderLaunchAgentPlist({
  label,
  programArguments,
  workingDirectory,
  stdoutPath,
  stderrPath,
  keepAliveOnFailure = false,
  runAtLoad = true,
  startIntervalSeconds = null,
  throttleIntervalSeconds = 5,
  environmentVariables = safeEnvironmentMap(),
}) {
  validateLabel(label, "LaunchAgent label");
  if (!Array.isArray(programArguments) || programArguments.length === 0) {
    throw new TypeError("programArguments must be a non-empty array");
  }

  const sections = [
    `  <key>Label</key>\n  <string>${escapeXml(label)}</string>`,
    renderProgramArgumentsXml(programArguments),
  ];

  if (workingDirectory) {
    sections.push(
      `  <key>WorkingDirectory</key>\n  <string>${escapeXml(workingDirectory)}</string>`,
    );
  }
  if (runAtLoad) {
    sections.push("  <key>RunAtLoad</key>\n  <true/>");
  }
  if (keepAliveOnFailure) {
    sections.push(
      "  <key>KeepAlive</key>\n  <dict>\n    <key>SuccessfulExit</key>\n    <false/>\n  </dict>",
    );
    sections.push(
      `  <key>ThrottleInterval</key>\n  <integer>${Math.max(1, Math.trunc(throttleIntervalSeconds))}</integer>`,
    );
  }
  if (Number.isInteger(startIntervalSeconds) && startIntervalSeconds > 0) {
    sections.push(
      `  <key>StartInterval</key>\n  <integer>${startIntervalSeconds}</integer>`,
    );
  }
  if (stdoutPath) {
    sections.push(
      `  <key>StandardOutPath</key>\n  <string>${escapeXml(stdoutPath)}</string>`,
    );
  }
  if (stderrPath) {
    sections.push(
      `  <key>StandardErrorPath</key>\n  <string>${escapeXml(stderrPath)}</string>`,
    );
  }
  sections.push(renderEnvironmentXml(environmentVariables));

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    "<dict>",
    sections.join("\n"),
    "</dict>",
    "</plist>",
    "",
  ].join("\n");
}

/**
 * Builds the 4 LaunchAgent descriptors (teamhub, node-services, web, upgrader)
 * for a read-only `main` runtime worktree. Secrets stay out of plist XML;
 * each service reads `.env` / `0600` token files at execution time.
 */
export function buildRuntimeLaunchAgents({
  worktreePath,
  runtimeDir = defaultRuntimeDir(),
  launchAgentsDir = defaultLaunchAgentsDir(),
  labelPrefix = DEFAULT_LABEL_PREFIX,
  daemonServiceLabel = DEFAULT_DAEMON_LABEL,
  daemonCli = "linger-computer",
  daemonConfig,
  nodeExecutable = process.execPath,
  upgradeIntervalSeconds = DEFAULT_UPGRADE_INTERVAL_SECONDS,
  keepAwake = false,
  ingestRepo,
  branch = "main",
  remote = "origin",
  env = process.env,
}) {
  validateLabel(labelPrefix, "labelPrefix");
  validateLabel(daemonServiceLabel, "daemonServiceLabel");
  if (
    !Number.isInteger(upgradeIntervalSeconds) ||
    upgradeIntervalSeconds < 30
  ) {
    throw new RangeError("upgradeIntervalSeconds must be an integer >= 30");
  }

  const resolvedWorktree = path.resolve(worktreePath);
  const resolvedRuntime = path.resolve(runtimeDir);
  const resolvedAgentsDir = path.resolve(launchAgentsDir);
  const logsDir = path.join(resolvedRuntime, "logs");
  const launcherScript = path.join(
    resolvedWorktree,
    "evolution/runtime/launchd-setup.mjs",
  );
  const upgraderScript = path.join(
    resolvedWorktree,
    "evolution/runtime/rolling-upgrade.mjs",
  );
  const safeEnv = safeEnvironmentMap(env);
  const wrapCaffeinate = (args) =>
    keepAwake ? ["/usr/bin/caffeinate", "-i", "-s", ...args] : args;

  const teamhubLabel = validateLabel(`${labelPrefix}.teamhub`);
  const nodeServicesLabel = validateLabel(`${labelPrefix}.node-services`);
  const webLabel = validateLabel(`${labelPrefix}.web`);
  const upgraderLabel = validateLabel(`${labelPrefix}.upgrader`);

  const upgraderArgs = [
    nodeExecutable,
    upgraderScript,
    "upgrade",
    "--worktree",
    resolvedWorktree,
    "--runtime-dir",
    resolvedRuntime,
    "--branch",
    branch,
    "--remote",
    remote,
    "--label-prefix",
    labelPrefix,
    "--daemon-service-label",
    daemonServiceLabel,
    "--daemon-cli",
    daemonCli,
    "--finding-out",
    path.join(resolvedRuntime, "last-rollback-finding.json"),
  ];
  if (daemonConfig) {
    upgraderArgs.push("--daemon-config", path.resolve(daemonConfig));
  }
  if (ingestRepo) {
    upgraderArgs.push("--ingest-repo", ingestRepo);
  }

  const specs = [
    {
      service: "teamhub",
      label: teamhubLabel,
      plistPath: path.join(resolvedAgentsDir, `${teamhubLabel}.plist`),
      xml: renderLaunchAgentPlist({
        label: teamhubLabel,
        programArguments: wrapCaffeinate([
          nodeExecutable,
          launcherScript,
          "exec-service",
          "--service",
          "teamhub",
          "--worktree",
          resolvedWorktree,
          "--runtime-dir",
          resolvedRuntime,
        ]),
        workingDirectory: resolvedWorktree,
        stdoutPath: path.join(logsDir, "teamhub.log"),
        stderrPath: path.join(logsDir, "teamhub.log"),
        keepAliveOnFailure: true,
        runAtLoad: true,
        environmentVariables: safeEnv,
      }),
    },
    {
      service: "node-services",
      label: nodeServicesLabel,
      plistPath: path.join(resolvedAgentsDir, `${nodeServicesLabel}.plist`),
      xml: renderLaunchAgentPlist({
        label: nodeServicesLabel,
        programArguments: [
          nodeExecutable,
          launcherScript,
          "exec-service",
          "--service",
          "node-services",
          "--worktree",
          resolvedWorktree,
          "--runtime-dir",
          resolvedRuntime,
        ],
        workingDirectory: resolvedWorktree,
        stdoutPath: path.join(logsDir, "node-services.log"),
        stderrPath: path.join(logsDir, "node-services.log"),
        keepAliveOnFailure: true,
        runAtLoad: true,
        environmentVariables: safeEnv,
      }),
    },
    {
      service: "web",
      label: webLabel,
      plistPath: path.join(resolvedAgentsDir, `${webLabel}.plist`),
      xml: renderLaunchAgentPlist({
        label: webLabel,
        programArguments: [
          nodeExecutable,
          launcherScript,
          "exec-service",
          "--service",
          "web",
          "--worktree",
          resolvedWorktree,
          "--runtime-dir",
          resolvedRuntime,
        ],
        workingDirectory: resolvedWorktree,
        stdoutPath: path.join(logsDir, "web.log"),
        stderrPath: path.join(logsDir, "web.log"),
        keepAliveOnFailure: true,
        runAtLoad: true,
        environmentVariables: safeEnv,
      }),
    },
    {
      service: "upgrader",
      label: upgraderLabel,
      plistPath: path.join(resolvedAgentsDir, `${upgraderLabel}.plist`),
      xml: renderLaunchAgentPlist({
        label: upgraderLabel,
        programArguments: upgraderArgs,
        workingDirectory: resolvedWorktree,
        stdoutPath: path.join(logsDir, "upgrader.log"),
        stderrPath: path.join(logsDir, "upgrader.log"),
        keepAliveOnFailure: false,
        runAtLoad: false,
        startIntervalSeconds: upgradeIntervalSeconds,
        environmentVariables: safeEnv,
      }),
    },
  ];

  return specs;
}

async function writePrivateFileAtomic(filePath, content) {
  await mkdir(path.dirname(filePath), { recursive: true });
  if (existsSync(filePath)) {
    const info = await lstat(filePath);
    if (info.isSymbolicLink()) {
      throw new Error(`Refusing to overwrite symlink target: ${filePath}`);
    }
  }
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  await writeFile(tmpPath, content, { encoding: "utf8", mode: 0o600 });
  await chmod(tmpPath, 0o600);
  await rename(tmpPath, filePath);
}

export async function ensureWebControlToken(runtimeDir) {
  const tokenPath = path.join(path.resolve(runtimeDir), "web-control.token");
  if (existsSync(tokenPath)) {
    const info = await lstat(tokenPath);
    if (info.isSymbolicLink()) {
      throw new Error(`Refusing symlinked web control token: ${tokenPath}`);
    }
    const existing = (await readFile(tokenPath, "utf8")).trim();
    if (existing.length >= 32) {
      return { tokenPath, created: false };
    }
  }
  const token = randomBytes(32).toString("hex");
  await writePrivateFileAtomic(tokenPath, `${token}\n`);
  return { tokenPath, created: true };
}

function parseEnvFile(text) {
  const values = {};
  for (const rawLine of String(text ?? "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    let value = line.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    values[key] = value;
  }
  return values;
}

async function loadWorktreeEnv(worktreePath) {
  const merged = {};
  const defaultsPath = path.join(worktreePath, "scripts/local-defaults.env");
  if (existsSync(defaultsPath)) {
    Object.assign(merged, parseEnvFile(await readFile(defaultsPath, "utf8")));
  }
  const dotenvPath = path.join(worktreePath, ".env");
  if (existsSync(dotenvPath)) {
    Object.assign(merged, parseEnvFile(await readFile(dotenvPath, "utf8")));
  }
  return { ...merged, ...process.env };
}

async function runSupervisedChild(command, args, options) {
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env,
      stdio: "inherit",
    });
    const forward = (signal) => {
      if (!child.killed) {
        child.kill(signal);
      }
    };
    const onSigterm = () => forward("SIGTERM");
    const onSigint = () => forward("SIGINT");
    process.on("SIGTERM", onSigterm);
    process.on("SIGINT", onSigint);
    child.once("exit", (code, signal) => {
      process.off("SIGTERM", onSigterm);
      process.off("SIGINT", onSigint);
      if (signal) {
        resolve(128);
        return;
      }
      resolve(code ?? 0);
    });
    child.once("error", () => {
      process.off("SIGTERM", onSigterm);
      process.off("SIGINT", onSigint);
      resolve(1);
    });
  });
}

async function execRuntimeService({ service, worktreePath, runtimeDir }) {
  const resolvedWorktree = path.resolve(worktreePath);
  const resolvedRuntime = path.resolve(runtimeDir);
  const env = await loadWorktreeEnv(resolvedWorktree);

  if (service === "teamhub") {
    const bin = path.join(resolvedRuntime, "current/bin/teamhub");
    if (!existsSync(bin)) {
      throw new Error(
        `Staged TeamHub binary not found at ${bin}. Run rolling-upgrade or prebuild first.`,
      );
    }
    return runSupervisedChild(bin, [], { cwd: resolvedWorktree, env });
  }

  if (service === "node-services") {
    const distEntry = path.join(
      resolvedRuntime,
      "current/node-services-dist/main.js",
    );
    const supervisor = path.join(
      resolvedWorktree,
      "apps/node-services/scripts/dev-supervisor.ts",
    );
    if (existsSync(distEntry)) {
      return runSupervisedChild(
        process.execPath,
        [distEntry, "--wait-teamhub"],
        { cwd: path.join(resolvedWorktree, "apps/node-services"), env },
      );
    }
    return runSupervisedChild(
      process.execPath,
      ["--import", "tsx", supervisor],
      { cwd: path.join(resolvedWorktree, "apps/node-services"), env },
    );
  }

  if (service === "web") {
    const staticHost = path.join(resolvedWorktree, "apps/web/static-host.mjs");
    const webRoot = path.join(resolvedRuntime, "current/web-dist");
    const { tokenPath } = await ensureWebControlToken(resolvedRuntime);
    const controlToken = (await readFile(tokenPath, "utf8")).trim();
    const webEnv = {
      ...env,
      LINGER_WEB_ROOT: existsSync(webRoot)
        ? webRoot
        : path.join(resolvedWorktree, "apps/web/dist"),
      LINGER_ALLOWED_WEB_ROOT: path.join(resolvedRuntime, "releases"),
      LINGER_WEB_CONTROL_TOKEN: controlToken,
    };
    return runSupervisedChild(process.execPath, [staticHost], {
      cwd: resolvedWorktree,
      env: webEnv,
    });
  }

  throw new TypeError(`Unsupported exec-service target: ${service}`);
}

export async function initRuntimeWorktree({
  repoPath,
  worktreePath,
  runtimeDir = defaultRuntimeDir(),
  branch = "main",
  dryRun = false,
  execCmd = async (file, args, opts) => {
    const { stdout, stderr } = await execFileAsync(file, args, opts);
    return { stdout: String(stdout ?? ""), stderr: String(stderr ?? "") };
  },
}) {
  const resolvedRepo = path.resolve(repoPath);
  const resolvedWorktree = path.resolve(worktreePath);
  const resolvedRuntime = path.resolve(runtimeDir);
  const planned = {
    repo_path: resolvedRepo,
    worktree_path: resolvedWorktree,
    runtime_dir: resolvedRuntime,
    branch,
    directories: [
      path.join(resolvedRuntime, "releases"),
      path.join(resolvedRuntime, "current", "bin"),
      path.join(resolvedRuntime, "backups"),
      path.join(resolvedRuntime, "logs"),
    ],
    worktree_exists: existsSync(resolvedWorktree),
  };

  if (dryRun) {
    return { ok: true, dry_run: true, ...planned };
  }

  for (const dir of planned.directories) {
    await mkdir(dir, { recursive: true, mode: 0o700 });
  }
  const tokenInfo = await ensureWebControlToken(resolvedRuntime);
  if (!planned.worktree_exists) {
    await mkdir(path.dirname(resolvedWorktree), { recursive: true });
    await execCmd("git", ["worktree", "add", resolvedWorktree, branch], {
      cwd: resolvedRepo,
    });
  }
  return {
    ok: true,
    dry_run: false,
    ...planned,
    web_control_token_path: tokenInfo.tokenPath,
    web_control_token_created: tokenInfo.created,
  };
}

export async function installLaunchAgents(options) {
  const specs = buildRuntimeLaunchAgents(options);
  const runtimeDir = path.resolve(options.runtimeDir ?? defaultRuntimeDir());
  const dryRun = options.dryRun === true;
  const uid =
    options.uid ??
    (typeof process.getuid === "function" ? process.getuid() : 501);
  const execCmd =
    options.execCmd ??
    (async (file, args, opts) => {
      const { stdout, stderr } = await execFileAsync(file, args, opts);
      return { stdout: String(stdout ?? ""), stderr: String(stderr ?? "") };
    });

  if (dryRun) {
    return {
      ok: true,
      dry_run: true,
      uid,
      agents: specs.map(({ service, label, plistPath, xml }) => ({
        service,
        label,
        plist_path: plistPath,
        bootstrap_command: `launchctl bootstrap gui/${uid} ${plistPath}`,
        xml,
      })),
    };
  }

  await mkdir(path.join(runtimeDir, "logs"), { recursive: true, mode: 0o700 });
  await ensureWebControlToken(runtimeDir);

  for (const spec of specs) {
    await writePrivateFileAtomic(spec.plistPath, spec.xml);
    if (options.load !== false && process.platform === "darwin") {
      await execCmd("launchctl", ["bootout", `gui/${uid}/${spec.label}`], {
        timeout: 15_000,
      }).catch(() => undefined);
      await execCmd("launchctl", ["bootstrap", `gui/${uid}`, spec.plistPath], {
        timeout: 15_000,
      });
    }
  }

  return {
    ok: true,
    dry_run: false,
    uid,
    loaded: options.load !== false && process.platform === "darwin",
    agents: specs.map(({ service, label, plistPath }) => ({
      service,
      label,
      plist_path: plistPath,
    })),
  };
}

export async function uninstallLaunchAgents({
  launchAgentsDir = defaultLaunchAgentsDir(),
  labelPrefix = DEFAULT_LABEL_PREFIX,
  dryRun = false,
  uid = typeof process.getuid === "function" ? process.getuid() : 501,
  execCmd = async (file, args, opts) => {
    const { stdout, stderr } = await execFileAsync(file, args, opts);
    return { stdout: String(stdout ?? ""), stderr: String(stderr ?? "") };
  },
}) {
  validateLabel(labelPrefix, "labelPrefix");
  const resolvedAgentsDir = path.resolve(launchAgentsDir);
  const removed = [];
  for (const service of RUNTIME_SERVICES) {
    const label = validateLabel(`${labelPrefix}.${service}`);
    const plistPath = path.join(resolvedAgentsDir, `${label}.plist`);
    removed.push({ service, label, plist_path: plistPath });
    if (dryRun) continue;
    if (process.platform === "darwin") {
      await execCmd("launchctl", ["bootout", `gui/${uid}/${label}`], {
        timeout: 15_000,
      }).catch(() => undefined);
    }
    await rm(plistPath, { force: true });
  }
  return { ok: true, dry_run: dryRun, uid, agents: removed };
}

function usageText() {
  return `Usage:
  node evolution/runtime/launchd-setup.mjs <init-worktree|render|install|uninstall|exec-service> [options]

Subcommands:
  init-worktree   Create/initialize read-only main runtime worktree & ~/.lingerx/runtime
  render          Render secret-free macOS LaunchAgent plists (dry-run by default unless --out-dir)
  install         Write LaunchAgent plists (0600) and bootstrap via launchctl (supports --dry-run)
  uninstall       Bootout and remove runtime LaunchAgent plists
  exec-service    Internal LaunchAgent wrapper loading .env / 0600 tokens cleanly at runtime

Options:
  --repo <path>                Source git repository (init-worktree)
  --worktree <path>            Read-only main runtime worktree path
  --runtime-dir <path>         Runtime state directory (default: ~/.lingerx/runtime)
  --out-dir <path>             LaunchAgents output directory (default: ~/Library/LaunchAgents)
  --label-prefix <id>          LaunchAgent label prefix (default: com.lingerx.runtime)
  --daemon-service-label <id>  Local Computer Daemon label (default: com.lingerx.computer-daemon)
  --daemon-cli <path>          linger-computer CLI path (default: linger-computer)
  --daemon-config <path>       Optional linger-computer config path
  --interval <seconds>         Upgrader StartInterval in seconds (default: 180, min: 30)
  --branch <name>              Runtime worktree branch (default: main)
  --remote <name>              Git remote name (default: origin)
  --ingest-repo <owner/repo>   Auto-file rollback findings to GitHub Issues
  --keep-awake                 Wrap teamhub service with /usr/bin/caffeinate -i -s
  --no-load                    Write plists without calling launchctl bootstrap
  --service <name>             Service target for exec-service (teamhub|node-services|web)
  --dry-run                    Preview without writing files or calling launchctl
  -h, --help                   Show this help message
`;
}

export async function runCli(
  argv = process.argv.slice(2),
  io = { stdout: process.stdout, stderr: process.stderr },
) {
  if (argv.length === 0 || argv.includes("-h") || argv.includes("--help")) {
    io.stdout.write(usageText());
    return 0;
  }
  const subcommand = argv[0];
  if (
    ![
      "init-worktree",
      "render",
      "install",
      "uninstall",
      "exec-service",
    ].includes(subcommand)
  ) {
    io.stderr.write(`Unknown subcommand: ${subcommand}\n\n${usageText()}`);
    return 1;
  }

  let parsed;
  try {
    parsed = parseArgs({
      args: argv.slice(1),
      allowPositionals: false,
      options: {
        repo: { type: "string" },
        worktree: { type: "string" },
        "runtime-dir": { type: "string" },
        "out-dir": { type: "string" },
        "label-prefix": { type: "string" },
        "daemon-service-label": { type: "string" },
        "daemon-cli": { type: "string" },
        "daemon-config": { type: "string" },
        interval: { type: "string" },
        branch: { type: "string" },
        remote: { type: "string" },
        "ingest-repo": { type: "string" },
        service: { type: "string" },
        "keep-awake": { type: "boolean", default: false },
        "no-load": { type: "boolean", default: false },
        "dry-run": { type: "boolean", default: false },
      },
    });
  } catch (error) {
    io.stderr.write(
      `${error instanceof Error ? error.message : String(error)}\n`,
    );
    return 1;
  }

  const v = parsed.values;
  try {
    if (subcommand === "exec-service") {
      if (!v.service || !v.worktree) {
        io.stderr.write("--service and --worktree are required\n");
        return 1;
      }
      return await execRuntimeService({
        service: v.service,
        worktreePath: v.worktree,
        runtimeDir: v["runtime-dir"] ?? defaultRuntimeDir(),
      });
    }

    if (subcommand === "init-worktree") {
      if (!v.repo || !v.worktree) {
        io.stderr.write("--repo and --worktree are required\n");
        return 1;
      }
      const res = await initRuntimeWorktree({
        repoPath: v.repo,
        worktreePath: v.worktree,
        runtimeDir: v["runtime-dir"] ?? defaultRuntimeDir(),
        branch: v.branch ?? "main",
        dryRun: v["dry-run"],
      });
      io.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
      return 0;
    }

    if (subcommand === "uninstall") {
      const res = await uninstallLaunchAgents({
        launchAgentsDir: v["out-dir"] ?? defaultLaunchAgentsDir(),
        labelPrefix: v["label-prefix"] ?? DEFAULT_LABEL_PREFIX,
        dryRun: v["dry-run"],
      });
      io.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
      return 0;
    }

    if (!v.worktree) {
      io.stderr.write("--worktree <path> is required\n");
      return 1;
    }
    const interval =
      v.interval !== undefined
        ? Number(v.interval)
        : DEFAULT_UPGRADE_INTERVAL_SECONDS;
    const sharedOpts = {
      worktreePath: v.worktree,
      runtimeDir: v["runtime-dir"] ?? defaultRuntimeDir(),
      launchAgentsDir: v["out-dir"] ?? defaultLaunchAgentsDir(),
      labelPrefix: v["label-prefix"] ?? DEFAULT_LABEL_PREFIX,
      daemonServiceLabel: v["daemon-service-label"] ?? DEFAULT_DAEMON_LABEL,
      daemonCli: v["daemon-cli"] ?? "linger-computer",
      daemonConfig: v["daemon-config"],
      upgradeIntervalSeconds: interval,
      keepAwake: v["keep-awake"],
      ingestRepo: v["ingest-repo"],
      branch: v.branch ?? "main",
      remote: v.remote ?? "origin",
    };

    if (subcommand === "render") {
      const res = await installLaunchAgents({
        ...sharedOpts,
        dryRun: v["dry-run"] || !v["out-dir"],
        load: false,
      });
      io.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
      return 0;
    }

    const res = await installLaunchAgents({
      ...sharedOpts,
      dryRun: v["dry-run"],
      load: !v["no-load"],
    });
    io.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    return 0;
  } catch (error) {
    io.stderr.write(
      `${JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) })}\n`,
    );
    return 1;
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
      process.exitCode = 1;
    },
  );
}
