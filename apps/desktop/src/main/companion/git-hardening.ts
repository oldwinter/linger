import { execFile, spawn } from "node:child_process";
import * as fsp from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export const GIT_CONFIG_PROBE_TIMEOUT_MS = 3_000;
export const GIT_CONFIG_PROBE_MAX_BUFFER = 256 * 1024;
export const MAX_DYNAMIC_GIT_DRIVERS = 256;
export const MAX_DYNAMIC_GIT_DRIVER_NAME_BYTES = 1024;
export const MAX_DYNAMIC_GIT_OVERRIDE_BYTES = 16 * 1024;

const DANGEROUS_CONFIG_PROBE_REGEX =
  "^(filter|hook|diff|merge|includeif)\\.|^core\\.attributesfile$";
const REPO_LOCAL_CONFIG_SCOPES = new Set(["local", "worktree", "submodule"]);
const CONFIG_AFFECTING_ENV_KEYS = new Set([
  "PATH",
  "PATHEXT",
  "HOME",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
  "XDG_CONFIG_HOME",
  "APPDATA",
  "LOCALAPPDATA",
  "PROGRAMDATA",
]);
const MAX_GITDIR_FILE_BYTES = 4096;
const KNOWN_GIT_CONFIG_SCOPES = new Set([
  "system",
  "global",
  "local",
  "worktree",
  "command",
  "submodule",
]);
const UNSAFE_DRIVER_SUBSECTION_RE = /[=\0\r\n]/u;
const STRICT_UTF8_DECODER = new TextDecoder("utf-8", {
  fatal: true,
  ignoreBOM: true,
});

export type GitConfigPair = readonly [key: string, value: string];

export type DynamicGitConfigResult =
  | {
      readonly ok: true;
      readonly args: readonly string[];
      readonly pairs: readonly GitConfigPair[];
      readonly gitUnavailable?: boolean;
    }
  | {
      readonly ok: false;
      readonly reason: string;
      readonly invalidGitDir?: boolean;
    };

export type HardenedGitPrefixResult =
  | {
      readonly ok: true;
      readonly args: readonly string[];
      readonly gitUnavailable?: boolean;
    }
  | {
      readonly ok: false;
      readonly reason: string;
      readonly invalidGitDir?: boolean;
    };

export type HardenedGitSubprocessEnvResult =
  | { readonly ok: true; readonly env: NodeJS.ProcessEnv }
  | { readonly ok: false; readonly reason: string };

/**
 * Strictly per-request / per-operation cache for dynamic Git config probes.
 * Callers MUST allocate a fresh session at the entry of each single request or
 * top-level operation and discard it upon return (never share across requests).
 */
export interface GitHardeningSession {
  readonly asyncProbes: Map<string, Promise<DynamicGitConfigResult>>;
  readonly syncProbes: Map<string, DynamicGitConfigResult>;
  probeSpawns: number;
}

export function createGitHardeningSession(): GitHardeningSession {
  return {
    asyncProbes: new Map(),
    syncProbes: new Map(),
    probeSpawns: 0,
  };
}

export interface GitConfigProbeOptions {
  readonly platform?: NodeJS.Platform;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly exactEnv?: NodeJS.ProcessEnv;
  readonly timeoutMs?: number;
  readonly probeSession?: GitHardeningSession;
}

export function gitDevNullPath(
  platform: NodeJS.Platform = process.platform,
): string {
  return platform === "win32" ? "NUL" : "/dev/null";
}

export function staticHardenedGitConfigPairs(
  platform: NodeJS.Platform = process.platform,
): readonly GitConfigPair[] {
  return [
    ["core.quotepath", "false"],
    ["core.fsmonitor", "false"],
    ["core.hooksPath", gitDevNullPath(platform)],
    ["core.pager", "cat"],
    ["core.sshCommand", "false"],
    ["core.askPass", ""],
    ["core.editor", "false"],
    ["core.gitProxy", ""],
    ["credential.helper", ""],
    ["sequence.editor", "false"],
    ["protocol.allow", "never"],
    ["protocol.file.allow", "never"],
    ["protocol.git.allow", "never"],
    ["protocol.ssh.allow", "never"],
    ["protocol.http.allow", "never"],
    ["protocol.https.allow", "never"],
    ["protocol.ext.allow", "never"],
    ["submodule.recurse", "false"],
    ["status.relativePaths", "true"],
    ["diff.external", ""],
    ["diff.mnemonicPrefix", "false"],
    ["diff.noprefix", "false"],
    ["log.showSignature", "false"],
    ["gpg.program", "false"],
    ["gpg.openpgp.program", "false"],
    ["gpg.x509.program", "false"],
    ["gpg.ssh.program", "false"],
    ["gc.auto", "0"],
    ["maintenance.auto", "false"],
    ["init.templateDir", ""],
  ];
}

export function hardenedGitPrefixArgs(
  platform: NodeJS.Platform = process.platform,
): readonly string[] {
  const args: string[] = ["--no-pager", "--literal-pathspecs"];
  for (const [key, value] of staticHardenedGitConfigPairs(platform)) {
    args.push("-c", `${key}=${value}`);
  }
  return args;
}

export const HARDENED_GIT_PREFIX_ARGS: readonly string[] =
  hardenedGitPrefixArgs(process.platform);

/**
 * Strips all inherited GIT_* and SSH_ASKPASS* variables case-insensitively and
 * applies non-interactive, literal-pathspec defaults so ambient environment
 * cannot redirect Git config, diff, SSH, pager, editor, or askpass helpers.
 */
export function hardenedGitEnv(
  env?: Readonly<Record<string, string | undefined>>,
): NodeJS.ProcessEnv {
  const source = env ?? process.env;
  const cleaned: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(source)) {
    const upper = key.toUpperCase();
    if (
      upper.startsWith("GIT_") ||
      upper === "SSH_ASKPASS" ||
      upper === "SSH_ASKPASS_REQUIRE"
    ) {
      continue;
    }
    cleaned[key] = value;
  }
  cleaned.GIT_TERMINAL_PROMPT = "0";
  cleaned.GIT_LITERAL_PATHSPECS = "1";
  cleaned.GCM_INTERACTIVE = "never";
  cleaned.SSH_ASKPASS = "";
  cleaned.SSH_ASKPASS_REQUIRE = "never";
  return cleaned;
}

function decodeProbeEntries(
  rawStdout: Buffer | string,
):
  | { readonly ok: true; readonly entries: readonly string[] }
  | { readonly ok: false; readonly reason: string } {
  const entries: string[] = [];
  if (Buffer.isBuffer(rawStdout)) {
    let start = 0;
    for (let i = 0; i <= rawStdout.byteLength; i += 1) {
      if (i < rawStdout.byteLength && rawStdout[i] !== 0) continue;
      if (i === rawStdout.byteLength && start === rawStdout.byteLength) break;
      const slice = rawStdout.subarray(start, i);
      start = i + 1;
      if (slice.byteLength === 0) {
        return {
          ok: false,
          reason: "Git config safety probe returned an empty config key.",
        };
      }
      try {
        entries.push(STRICT_UTF8_DECODER.decode(slice));
      } catch {
        return {
          ok: false,
          reason:
            "Git config contains non-UTF-8 driver bytes that cannot be neutralized safely.",
        };
      }
    }
    return { ok: true, entries };
  }

  let start = 0;
  for (let i = 0; i <= rawStdout.length; i += 1) {
    if (i < rawStdout.length && rawStdout.charCodeAt(i) !== 0) continue;
    if (i === rawStdout.length && start === rawStdout.length) break;
    const slice = rawStdout.slice(start, i);
    start = i + 1;
    if (slice.length === 0) {
      return {
        ok: false,
        reason: "Git config safety probe returned an empty config key.",
      };
    }
    entries.push(slice);
  }
  return { ok: true, entries };
}

/**
 * Parses NUL-delimited output from `git config --includes --name-only -z
 * --get-regexp '^(filter|hook|diff|merge)\.'` and builds neutralizing `-c`
 * overrides for every discovered filter, hook, external diff, and merge driver.
 * Fails closed on un-neutralizable subsection names (such as `=`, CR/LF, NUL,
 * non-UTF-8 bytes) or pathological config sizes.
 */
export function parseDangerousGitConfigOverrides(
  rawStdout: Buffer | string,
): DynamicGitConfigResult {
  const decoded = decodeProbeEntries(rawStdout);
  if (!decoded.ok) return decoded;
  return collectDangerousDriverOverrides(decoded.entries);
}

/**
 * Parses `--show-scope --name-only -z` probe output where each record is an
 * alternating `(scope, key)` pair. Rejects conditional `includeIf.*` entries
 * in repo-local (`local`, `worktree`, `submodule`) scopes because branch or
 * worktree creation (`git worktree add -b ...`) can flip `onbranch:` /
 * `gitdir:` predicates after the probe runs.
 */
export function parseScopedDangerousGitConfigOverrides(
  rawStdout: Buffer | string,
): DynamicGitConfigResult {
  const decoded = decodeProbeEntries(rawStdout);
  if (!decoded.ok) return decoded;
  if (decoded.entries.length % 2 !== 0) {
    return {
      ok: false,
      reason: "Git config safety probe returned malformed scoped output.",
    };
  }

  const keys: string[] = [];
  let neutralizeAttributesFile = false;
  for (let i = 0; i < decoded.entries.length; i += 2) {
    const scope = decoded.entries[i]!.toLowerCase();
    const key = decoded.entries[i + 1]!;
    if (!KNOWN_GIT_CONFIG_SCOPES.has(scope)) {
      return {
        ok: false,
        reason: `Git config safety probe returned unexpected scope: ${scope}.`,
      };
    }
    const lowerKey = key.toLowerCase();
    if (REPO_LOCAL_CONFIG_SCOPES.has(scope)) {
      if (lowerKey.startsWith("includeif.")) {
        return {
          ok: false,
          reason:
            "Refusing to run Git on repository with conditional includeIf directive in local Git config.",
        };
      }
      if (lowerKey === "core.attributesfile") {
        neutralizeAttributesFile = true;
      }
    }
    keys.push(key);
  }

  return collectDangerousDriverOverrides(keys, { neutralizeAttributesFile });
}

function collectDangerousDriverOverrides(
  entries: readonly string[],
  options?: { readonly neutralizeAttributesFile?: boolean },
): DynamicGitConfigResult {
  const filterDrivers = new Set<string>();
  const hookDrivers = new Set<string>();
  const diffDrivers = new Set<string>();
  const mergeDrivers = new Set<string>();

  for (const entry of entries) {
    const firstDot = entry.indexOf(".");
    const lastDot = entry.lastIndexOf(".");
    if (firstDot <= 0 || lastDot <= firstDot) {
      // Two-part keys such as diff.external have no driver subsection and are
      // neutralized statically by hardenedGitPrefixArgs().
      continue;
    }

    const section = entry.slice(0, firstDot).toLowerCase();
    const subsection = entry.slice(firstDot + 1, lastDot);
    const key = entry.slice(lastDot + 1).toLowerCase();

    let targetSet: Set<string> | undefined;
    if (section === "filter") {
      targetSet = filterDrivers;
    } else if (section === "hook") {
      targetSet = hookDrivers;
    } else if (
      section === "diff" &&
      (key === "command" || key === "textconv")
    ) {
      targetSet = diffDrivers;
    } else if (section === "merge" && key === "driver") {
      targetSet = mergeDrivers;
    } else {
      continue;
    }

    if (UNSAFE_DRIVER_SUBSECTION_RE.test(subsection)) {
      return {
        ok: false,
        reason: `Refusing to run Git on repository with un-neutralizable ${section} driver name.`,
      };
    }
    if (
      Buffer.byteLength(subsection, "utf8") > MAX_DYNAMIC_GIT_DRIVER_NAME_BYTES
    ) {
      return {
        ok: false,
        reason: `Refusing to run Git on repository with oversized ${section} driver name.`,
      };
    }

    targetSet.add(subsection);
    const totalDrivers =
      filterDrivers.size +
      hookDrivers.size +
      diffDrivers.size +
      mergeDrivers.size;
    if (totalDrivers > MAX_DYNAMIC_GIT_DRIVERS) {
      return {
        ok: false,
        reason: `Refusing to run Git on repository exceeding ${MAX_DYNAMIC_GIT_DRIVERS} dynamic config drivers.`,
      };
    }
  }

  const pairs: GitConfigPair[] = [];
  const args: string[] = [];
  let totalOverrideBytes = 0;

  const pushPair = (key: string, value: string): boolean => {
    const serialized = `${key}=${value}`;
    totalOverrideBytes += Buffer.byteLength(serialized, "utf8") + 4;
    if (totalOverrideBytes > MAX_DYNAMIC_GIT_OVERRIDE_BYTES) {
      return false;
    }
    pairs.push([key, value]);
    args.push("-c", serialized);
    return true;
  };

  for (const name of filterDrivers) {
    if (
      !pushPair(`filter.${name}.clean`, "") ||
      !pushPair(`filter.${name}.smudge`, "") ||
      !pushPair(`filter.${name}.process`, "") ||
      !pushPair(`filter.${name}.required`, "false")
    ) {
      return {
        ok: false,
        reason: "Refusing to run Git: dynamic config override budget exceeded.",
      };
    }
  }

  for (const name of hookDrivers) {
    if (
      !pushPair(`hook.${name}.command`, "") ||
      !pushPair(`hook.${name}.event`, "")
    ) {
      return {
        ok: false,
        reason: "Refusing to run Git: dynamic config override budget exceeded.",
      };
    }
  }

  for (const name of diffDrivers) {
    if (
      !pushPair(`diff.${name}.command`, "") ||
      !pushPair(`diff.${name}.textconv`, "") ||
      !pushPair(`diff.${name}.cachetextconv`, "false")
    ) {
      return {
        ok: false,
        reason: "Refusing to run Git: dynamic config override budget exceeded.",
      };
    }
  }

  for (const name of mergeDrivers) {
    if (!pushPair(`merge.${name}.driver`, "")) {
      return {
        ok: false,
        reason: "Refusing to run Git: dynamic config override budget exceeded.",
      };
    }
  }

  if (options?.neutralizeAttributesFile) {
    if (!pushPair("core.attributesFile", "")) {
      return {
        ok: false,
        reason: "Refusing to run Git: dynamic config override budget exceeded.",
      };
    }
  }

  return { ok: true, args, pairs };
}

interface ExecFileErrorShape {
  readonly code?: unknown;
  readonly killed?: unknown;
  readonly signal?: unknown;
  readonly stdout?: unknown;
  readonly stderr?: unknown;
  readonly message?: unknown;
}

function rawByteLength(value: unknown): number {
  if (Buffer.isBuffer(value)) return value.byteLength;
  if (typeof value === "string") return Buffer.byteLength(value, "utf8");
  return 0;
}

function rawTextTrimmed(value: unknown): string {
  if (Buffer.isBuffer(value)) return value.toString("utf8").trim();
  if (typeof value === "string") return value.trim();
  return "";
}

function buildConfigProbeArgs(platform: NodeJS.Platform): readonly string[] {
  return [
    "--no-pager",
    "--literal-pathspecs",
    "-c",
    "core.fsmonitor=false",
    "-c",
    `core.hooksPath=${gitDevNullPath(platform)}`,
    "-c",
    "core.pager=cat",
    "-c",
    "core.sshCommand=false",
    "-c",
    "core.askPass=",
    "-c",
    "core.editor=false",
    "-c",
    "core.gitProxy=",
    "-c",
    "credential.helper=",
    "-c",
    "sequence.editor=false",
    "config",
    "--includes",
    "--show-scope",
    "--name-only",
    "-z",
    "--get-regexp",
    DANGEROUS_CONFIG_PROBE_REGEX,
  ];
}

async function isExistingDirectory(dirPath: string): Promise<boolean> {
  try {
    return (await fsp.stat(dirPath)).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Structurally checks whether `cwd/.git` is a regular gitdir pointer file whose
 * referenced directory does not exist (e.g., a corrupted worktree `.git` file).
 * Never runs Git and never matches localized stderr prose.
 */
async function hasBrokenGitDirFile(cwd: string): Promise<boolean> {
  try {
    const dotGit = path.join(cwd, ".git");
    const lst = await fsp.lstat(dotGit);
    if (
      lst.isSymbolicLink() ||
      !lst.isFile() ||
      lst.size <= 0 ||
      lst.size > MAX_GITDIR_FILE_BYTES
    ) {
      return false;
    }
    const raw = (await fsp.readFile(dotGit, "utf8")).trim();
    if (!raw.startsWith("gitdir:")) return false;
    const target = raw.slice("gitdir:".length).trim();
    if (!target) return true;
    const resolved = path.isAbsolute(target)
      ? target
      : path.resolve(cwd, target);
    return !(await isExistingDirectory(resolved));
  } catch {
    return false;
  }
}

function probeSessionCacheKey(
  cwd: string,
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
): string {
  const pathApi = platform === "win32" ? path.win32 : path.posix;
  const normalizedCwd = pathApi.resolve(cwd);
  const envParts: string[] = [];
  for (const [key, value] of Object.entries(env)) {
    const upper = key.toUpperCase();
    if (upper.startsWith("GIT_") || CONFIG_AFFECTING_ENV_KEYS.has(upper)) {
      envParts.push(`${key}=${value ?? ""}`);
    }
  }
  envParts.sort();
  return `${platform}\0${timeoutMs}\0${normalizedCwd}\0${envParts.join("\0")}`;
}

async function runDynamicGitConfigProbe(
  cwd: string,
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  timeout: number,
): Promise<DynamicGitConfigResult> {
  try {
    const { stdout } = await execFileAsync(
      "git",
      buildConfigProbeArgs(platform),
      {
        cwd,
        timeout,
        maxBuffer: GIT_CONFIG_PROBE_MAX_BUFFER,
        encoding: "buffer",
        env,
        windowsHide: true,
      },
    );
    return parseScopedDangerousGitConfigOverrides(stdout);
  } catch (error) {
    const err = error as ExecFileErrorShape | undefined;
    const stdoutBytes = rawByteLength(err?.stdout);
    const stderrText = rawTextTrimmed(err?.stderr);
    // `git config --get-regexp` exits 1 with empty stdout/stderr when no keys match.
    if (
      err?.code === 1 &&
      err.killed !== true &&
      !err.signal &&
      stdoutBytes === 0 &&
      stderrText.length === 0
    ) {
      return { ok: true, args: [], pairs: [] };
    }
    // Missing `git` executable in PATH yields spawn-level ENOENT on an existing cwd;
    // distinguish from malformed/unreadable config (numeric exit 128) or missing cwd.
    if (
      err?.code === "ENOENT" &&
      err.killed !== true &&
      !err.signal &&
      stdoutBytes === 0 &&
      stderrText.length === 0 &&
      (await isExistingDirectory(cwd))
    ) {
      return { ok: true, args: [], pairs: [], gitUnavailable: true };
    }
    const detail =
      stderrText ||
      (typeof err?.message === "string" && err.message.trim()
        ? err.message.trim()
        : "unknown probe error");
    if (
      err?.code === 128 &&
      err.killed !== true &&
      !err.signal &&
      stdoutBytes === 0 &&
      (await hasBrokenGitDirFile(cwd))
    ) {
      return {
        ok: false,
        reason: `Git config safety probe failed closed: ${detail}`,
        invalidGitDir: true,
      };
    }
    return {
      ok: false,
      reason: `Git config safety probe failed closed: ${detail}`,
    };
  }
}

/**
 * Runs a bounded, read-only `git config --includes --show-scope` probe against
 * `cwd` to enumerate repository/included filter, hook, diff, merge, local
 * `core.attributesFile`, and local `includeIf` entries and generate
 * neutralizing `-c` overrides. Fails closed on any non-benign error, timeout,
 * local `includeIf`, or un-neutralizable key.
 */
export async function probeDynamicGitConfigOverrides(
  cwd: string,
  options?: GitConfigProbeOptions,
): Promise<DynamicGitConfigResult> {
  const platform = options?.platform ?? process.platform;
  const env = options?.exactEnv ?? hardenedGitEnv(options?.env);
  const timeout = options?.timeoutMs ?? GIT_CONFIG_PROBE_TIMEOUT_MS;
  const session = options?.probeSession;

  if (!session) {
    return runDynamicGitConfigProbe(cwd, platform, env, timeout);
  }

  const key = probeSessionCacheKey(cwd, platform, env, timeout);
  const cached = session.asyncProbes.get(key);
  if (cached) return cached;

  session.probeSpawns += 1;
  const pending = runDynamicGitConfigProbe(cwd, platform, env, timeout);
  session.asyncProbes.set(key, pending);
  return pending;
}

export async function resolveHardenedGitPrefixArgs(
  cwd: string,
  options?: GitConfigProbeOptions,
): Promise<HardenedGitPrefixResult> {
  const platform = options?.platform ?? process.platform;
  const dynamic = await probeDynamicGitConfigOverrides(cwd, options);
  if (!dynamic.ok) return dynamic;
  return {
    ok: true,
    args: [...hardenedGitPrefixArgs(platform), ...dynamic.args],
    ...(dynamic.gitUnavailable ? { gitUnavailable: true } : {}),
  };
}

/**
 * Builds a subprocess environment carrying all static and dynamically probed
 * Git safety overrides via GIT_CONFIG_COUNT/KEY/VALUE for helper CLIs (such as
 * `gh pr view`) that spawn Git internally inside an untrusted repository.
 */
export async function buildHardenedGitSubprocessEnv(
  cwd: string,
  options?: GitConfigProbeOptions,
): Promise<HardenedGitSubprocessEnvResult> {
  const platform = options?.platform ?? process.platform;
  const dynamic = await probeDynamicGitConfigOverrides(cwd, options);
  if (!dynamic.ok) return dynamic;
  if (dynamic.gitUnavailable) {
    return {
      ok: false,
      reason: "Git executable is not available in PATH.",
    };
  }

  const env = hardenedGitEnv(options?.env);
  const allPairs: readonly GitConfigPair[] = [
    ...staticHardenedGitConfigPairs(platform),
    ...dynamic.pairs,
  ];
  env.GIT_CONFIG_COUNT = String(allPairs.length);
  for (let i = 0; i < allPairs.length; i += 1) {
    const [key, value] = allPairs[i]!;
    env[`GIT_CONFIG_KEY_${i}`] = key;
    env[`GIT_CONFIG_VALUE_${i}`] = value;
  }
  return { ok: true, env };
}

export type HardenedGitExecResult =
  | { readonly ok: true; readonly stdout: string }
  | {
      readonly ok: false;
      readonly blocked?: boolean;
      readonly reason?: string;
    };

export type HardenedGitBoundedResult =
  | { readonly ok: true; readonly stdout: string; readonly capped: boolean }
  | {
      readonly ok: false;
      readonly blocked?: boolean;
      readonly reason?: string;
    };

export function unsafeGitConfigError(reason?: string): {
  readonly ok: false;
  readonly status: 403;
  readonly code: "UNSAFE_GIT_CONFIG";
  readonly message: string;
} {
  return {
    ok: false,
    status: 403,
    code: "UNSAFE_GIT_CONFIG",
    message: reason || "Repository Git configuration was blocked.",
  };
}

export type HardenedGitStderrResult =
  | { readonly ok: true; readonly stdout: string }
  | {
      readonly ok: false;
      readonly stderr: string;
      readonly blocked?: boolean;
    };

export async function runHardenedGitWithStderr(
  cwd: string,
  args: readonly string[],
  options: {
    readonly timeoutMs: number;
    readonly maxBuffer: number;
    readonly platform?: NodeJS.Platform;
    readonly env?: Readonly<Record<string, string | undefined>>;
    readonly probeSession?: GitHardeningSession;
    readonly extraProbeDir?: string;
  },
): Promise<HardenedGitStderrResult> {
  const probeOpts: GitConfigProbeOptions = {
    platform: options.platform,
    env: options.env,
    probeSession: options.probeSession,
  };
  const prefix = await resolveHardenedGitPrefixArgs(cwd, probeOpts);
  if (!prefix.ok) {
    return {
      ok: false,
      stderr: prefix.reason,
      ...(prefix.invalidGitDir ? {} : { blocked: true }),
    };
  }
  if (prefix.gitUnavailable) {
    return { ok: false, stderr: "spawn git ENOENT" };
  }

  const extraArgs: string[] = [];
  if (
    options.extraProbeDir &&
    (await isExistingDirectory(options.extraProbeDir))
  ) {
    const extraProbe = await probeDynamicGitConfigOverrides(
      options.extraProbeDir,
      probeOpts,
    );
    if (!extraProbe.ok && !extraProbe.invalidGitDir) {
      return { ok: false, stderr: extraProbe.reason, blocked: true };
    }
    if (extraProbe.ok && extraProbe.args.length > 0) {
      const seen = new Set(prefix.args);
      let combinedBytes = 0;
      for (const arg of prefix.args) {
        combinedBytes += Buffer.byteLength(arg, "utf8") + 1;
      }
      for (let i = 0; i < extraProbe.args.length; i += 2) {
        const pair = extraProbe.args[i + 1];
        if (pair !== undefined && !seen.has(pair)) {
          combinedBytes += Buffer.byteLength(pair, "utf8") + 4;
          if (combinedBytes > MAX_DYNAMIC_GIT_OVERRIDE_BYTES + 2048) {
            return {
              ok: false,
              stderr:
                "Refusing to run Git: combined dynamic config override budget exceeded.",
              blocked: true,
            };
          }
          seen.add(pair);
          extraArgs.push("-c", pair);
        }
      }
    }
  }

  try {
    const cmdArgs =
      extraArgs.length > 0
        ? [...prefix.args, ...extraArgs, ...args]
        : [...prefix.args, ...args];
    const { stdout } = await execFileAsync("git", cmdArgs, {
      cwd,
      timeout: options.timeoutMs,
      maxBuffer: options.maxBuffer,
      encoding: "utf8",
      env: hardenedGitEnv(options.env),
      windowsHide: true,
    });
    return { ok: true, stdout };
  } catch (error) {
    const rawStderr = (error as { stderr?: unknown } | undefined)?.stderr;
    const stderr =
      typeof rawStderr === "string"
        ? rawStderr.trim()
        : error instanceof Error
          ? error.message
          : String(error);
    return { ok: false, stderr };
  }
}

export async function runHardenedGit(
  cwd: string,
  args: readonly string[],
  options: {
    readonly timeoutMs: number;
    readonly maxBuffer: number;
    readonly platform?: NodeJS.Platform;
    readonly env?: Readonly<Record<string, string | undefined>>;
    readonly probeSession?: GitHardeningSession;
  },
): Promise<HardenedGitExecResult> {
  const res = await runHardenedGitWithStderr(cwd, args, options);
  if (res.ok) return { ok: true, stdout: res.stdout };
  return res.blocked
    ? { ok: false, blocked: true, reason: res.stderr }
    : { ok: false };
}

export async function runHardenedGitBounded(
  cwd: string,
  args: readonly string[],
  options: {
    readonly timeoutMs: number;
    readonly maxCaptureBytes: number;
    readonly platform?: NodeJS.Platform;
    readonly env?: Readonly<Record<string, string | undefined>>;
    readonly probeSession?: GitHardeningSession;
  },
): Promise<HardenedGitBoundedResult> {
  const prefix = await resolveHardenedGitPrefixArgs(cwd, {
    platform: options.platform,
    env: options.env,
    probeSession: options.probeSession,
  });
  if (!prefix.ok) {
    if (prefix.invalidGitDir) return { ok: false };
    return { ok: false, blocked: true, reason: prefix.reason };
  }
  if (prefix.gitUnavailable) {
    return { ok: false };
  }
  return new Promise((resolve) => {
    const child = spawn("git", [...prefix.args, ...args], {
      cwd,
      env: hardenedGitEnv(options.env),
      windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const chunks: Buffer[] = [];
    let collected = 0;
    let capped = false;
    let settled = false;
    let killTimer: NodeJS.Timeout | undefined;

    const finish = (result: HardenedGitBoundedResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutTimer);
      if (killTimer) clearTimeout(killTimer);
      resolve(result);
    };

    const terminateChild = (): void => {
      try {
        child.kill("SIGTERM");
      } catch {
        // Ignore already-exited child.
      }
      killTimer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // Ignore already-exited child.
        }
      }, 250);
    };

    const timeoutTimer = setTimeout(() => {
      terminateChild();
      finish({ ok: false });
    }, options.timeoutMs);

    child.stdout.on("data", (chunk: Buffer) => {
      if (capped || settled) return;
      const remaining = options.maxCaptureBytes - collected;
      if (chunk.byteLength <= remaining) {
        chunks.push(chunk);
        collected += chunk.byteLength;
      } else {
        if (remaining > 0) {
          chunks.push(chunk.subarray(0, remaining));
          collected += remaining;
        }
        capped = true;
        child.stdout.destroy();
        terminateChild();
      }
    });

    child.on("error", () => finish({ ok: false }));
    child.on("close", (code) => {
      if (capped || code === 0) {
        finish({
          ok: true,
          stdout: Buffer.concat(chunks, collected).toString("utf8"),
          capped,
        });
      } else {
        finish({ ok: false });
      }
    });
  });
}
