import { execFile, spawn } from "node:child_process";
import { constants as fsConstants } from "node:fs";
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
  "^(filter|hook|diff|merge|includeif)\\.|^(core\\.attributesfile|include\\.path)$";
const PROBE_STATIC_CONFIG_OVERRIDES =
  "core.fsmonitor=false core.pager=cat core.sshCommand=false core.askPass= core.editor=false core.gitProxy= credential.helper= sequence.editor=false".split(
    " ",
  );
const REPO_LOCAL_CONFIG_SCOPES = new Set(["local", "worktree", "submodule"]);
const CONFIG_AFFECTING_ENV_KEYS = new Set(
  "PATH PATHEXT HOME USERPROFILE HOMEDRIVE HOMEPATH XDG_CONFIG_HOME APPDATA LOCALAPPDATA PROGRAMDATA".split(
    " ",
  ),
);
const MAX_GITDIR_FILE_BYTES = 4096;
const KNOWN_GIT_CONFIG_SCOPES = new Set(
  "system global local worktree command submodule".split(" "),
);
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

/** Per-request/per-operation probe cache (never share across requests). */
export interface GitHardeningSession {
  readonly asyncProbes: Map<string, Promise<DynamicGitConfigResult>>;
  readonly syncProbes: Map<string, DynamicGitConfigResult>;
  probeSpawns: number;
}

export function createGitHardeningSession(): GitHardeningSession {
  return { asyncProbes: new Map(), syncProbes: new Map(), probeSpawns: 0 };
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

/** Strips inherited GIT_* and SSH_ASKPASS* vars and forces non-interactive defaults. */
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
  const buf = Buffer.isBuffer(rawStdout)
    ? rawStdout
    : Buffer.from(rawStdout, "utf8");
  const entries: string[] = [];
  let start = 0;
  for (let i = 0; i <= buf.byteLength; i += 1) {
    if (i < buf.byteLength && buf[i] !== 0) continue;
    if (i === buf.byteLength && start === buf.byteLength) break;
    const slice = buf.subarray(start, i);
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

/** Parses NUL-delimited `--name-only -z` config keys into neutralizing `-c` overrides. */
export function parseDangerousGitConfigOverrides(
  rawStdout: Buffer | string,
): DynamicGitConfigResult {
  const decoded = decodeProbeEntries(rawStdout);
  return decoded.ok
    ? collectDangerousDriverOverrides(decoded.entries)
    : decoded;
}

interface ScopedProbeParseOutcome {
  readonly result: DynamicGitConfigResult;
  readonly hasRepoLocalIncludePath: boolean;
}

function parseScopedDangerousGitConfigInternal(
  rawStdout: Buffer | string,
): ScopedProbeParseOutcome {
  const fail = (reason: string): ScopedProbeParseOutcome => ({
    result: { ok: false, reason },
    hasRepoLocalIncludePath: false,
  });
  const decoded = decodeProbeEntries(rawStdout);
  if (!decoded.ok) return { result: decoded, hasRepoLocalIncludePath: false };
  if (decoded.entries.length % 2 !== 0) {
    return fail("Git config safety probe returned malformed scoped output.");
  }

  const keys: string[] = [];
  let neutralizeAttributesFile = false;
  let hasRepoLocalIncludePath = false;
  for (let i = 0; i < decoded.entries.length; i += 2) {
    const scope = decoded.entries[i]!.toLowerCase();
    const key = decoded.entries[i + 1]!;
    if (!KNOWN_GIT_CONFIG_SCOPES.has(scope)) {
      return fail(
        `Git config safety probe returned unexpected scope: ${scope}.`,
      );
    }
    const lowerKey = key.toLowerCase();
    if (REPO_LOCAL_CONFIG_SCOPES.has(scope)) {
      if (lowerKey.startsWith("includeif.")) {
        return fail(
          "Refusing to run Git on repository with conditional includeIf directive in local Git config.",
        );
      }
      if (lowerKey === "core.attributesfile") neutralizeAttributesFile = true;
      else if (lowerKey === "include.path") hasRepoLocalIncludePath = true;
    }
    keys.push(key);
  }

  return {
    result: collectDangerousDriverOverrides(keys, { neutralizeAttributesFile }),
    hasRepoLocalIncludePath,
  };
}

/** Parses `--show-scope --name-only -z` output, rejecting repo-local `includeIf.*`. */
export function parseScopedDangerousGitConfigOverrides(
  rawStdout: Buffer | string,
): DynamicGitConfigResult {
  return parseScopedDangerousGitConfigInternal(rawStdout).result;
}

function collectDangerousDriverOverrides(
  entries: readonly string[],
  options?: { readonly neutralizeAttributesFile?: boolean },
): DynamicGitConfigResult {
  const filterDrivers = new Set<string>();
  const hookDrivers = new Set<string>();
  const diffDrivers = new Set<string>();
  const mergeDrivers = new Set<string>();

  const fail = (reason: string): DynamicGitConfigResult => ({
    ok: false,
    reason,
  });
  for (const entry of entries) {
    const firstDot = entry.indexOf(".");
    const lastDot = entry.lastIndexOf(".");
    if (firstDot <= 0 || lastDot <= firstDot) continue;

    const section = entry.slice(0, firstDot).toLowerCase();
    const subsection = entry.slice(firstDot + 1, lastDot);
    const key = entry.slice(lastDot + 1).toLowerCase();

    let targetSet: Set<string> | undefined;
    if (section === "filter") targetSet = filterDrivers;
    else if (section === "hook") targetSet = hookDrivers;
    else if (section === "diff" && (key === "command" || key === "textconv")) {
      targetSet = diffDrivers;
    } else if (section === "merge" && key === "driver") {
      targetSet = mergeDrivers;
    } else {
      continue;
    }

    if (UNSAFE_DRIVER_SUBSECTION_RE.test(subsection)) {
      return fail(
        `Refusing to run Git on repository with un-neutralizable ${section} driver name.`,
      );
    }
    if (
      Buffer.byteLength(subsection, "utf8") > MAX_DYNAMIC_GIT_DRIVER_NAME_BYTES
    ) {
      return fail(
        `Refusing to run Git on repository with oversized ${section} driver name.`,
      );
    }

    targetSet.add(subsection);
    if (
      filterDrivers.size +
        hookDrivers.size +
        diffDrivers.size +
        mergeDrivers.size >
      MAX_DYNAMIC_GIT_DRIVERS
    ) {
      return fail(
        `Refusing to run Git on repository exceeding ${MAX_DYNAMIC_GIT_DRIVERS} dynamic config drivers.`,
      );
    }
  }

  const pairs: GitConfigPair[] = [];
  const args: string[] = [];
  let totalOverrideBytes = 0;
  const pushPair = (key: string, value: string): boolean => {
    const serialized = `${key}=${value}`;
    totalOverrideBytes += Buffer.byteLength(serialized, "utf8") + 4;
    if (totalOverrideBytes > MAX_DYNAMIC_GIT_OVERRIDE_BYTES) return false;
    pairs.push([key, value]);
    args.push("-c", serialized);
    return true;
  };
  const pushAll = (items: readonly GitConfigPair[]): boolean =>
    items.every(([k, v]) => pushPair(k, v));
  const budgetErr = fail(
    "Refusing to run Git: dynamic config override budget exceeded.",
  );

  for (const n of filterDrivers) {
    if (
      !pushAll([
        [`filter.${n}.clean`, ""],
        [`filter.${n}.smudge`, ""],
        [`filter.${n}.process`, ""],
        [`filter.${n}.required`, "false"],
      ])
    ) {
      return budgetErr;
    }
  }
  for (const n of hookDrivers) {
    if (
      !pushAll([
        [`hook.${n}.command`, ""],
        [`hook.${n}.event`, ""],
      ])
    ) {
      return budgetErr;
    }
  }
  for (const n of diffDrivers) {
    if (
      !pushAll([
        [`diff.${n}.command`, ""],
        [`diff.${n}.textconv`, ""],
        [`diff.${n}.cachetextconv`, "false"],
      ])
    ) {
      return budgetErr;
    }
  }
  for (const n of mergeDrivers) {
    if (!pushPair(`merge.${n}.driver`, "")) return budgetErr;
  }
  if (
    options?.neutralizeAttributesFile &&
    !pushPair("core.attributesFile", "")
  ) {
    return budgetErr;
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

function rawExecDetail(
  err: ExecFileErrorShape | undefined,
  fallback: string,
): string {
  const stderr = rawTextTrimmed(err?.stderr);
  if (stderr) return stderr;
  return typeof err?.message === "string" && err.message.trim()
    ? err.message.trim()
    : fallback;
}

function buildConfigProbeArgs(
  platform: NodeJS.Platform,
  modeArgs: readonly string[],
): readonly string[] {
  const args = [
    "--no-pager",
    "--literal-pathspecs",
    "-c",
    `core.hooksPath=${gitDevNullPath(platform)}`,
  ];
  for (const pair of PROBE_STATIC_CONFIG_OVERRIDES) args.push("-c", pair);
  args.push("config", "--includes", "--show-scope", ...modeArgs);
  return args;
}

async function statKind(p: string, kind: "dir" | "file"): Promise<boolean> {
  try {
    const st = await fsp.stat(p);
    return kind === "dir" ? st.isDirectory() : st.isFile();
  } catch {
    return false;
  }
}

function execGitConfigProbe(
  cwd: string,
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  timeout: number,
  modeArgs: readonly string[],
): Promise<{ stdout: Buffer; stderr: Buffer }> {
  return execFileAsync("git", buildConfigProbeArgs(platform, modeArgs), {
    cwd,
    timeout,
    maxBuffer: GIT_CONFIG_PROBE_MAX_BUFFER,
    encoding: "buffer",
    env,
    windowsHide: true,
  });
}

/** Pure-FS check: true iff `cwd/.git` is a regular gitdir pointer whose target directory is missing. */
export async function hasBrokenGitDirFile(cwd: string): Promise<boolean> {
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
    return !(await statKind(resolved, "dir"));
  } catch {
    return false;
  }
}

async function resolveConfigOriginFile(
  cwd: string,
  originRaw: string,
): Promise<string | undefined> {
  if (!originRaw) return undefined;
  if (path.isAbsolute(originRaw)) return originRaw;
  let dir = path.resolve(cwd);
  let fallback: string | undefined;
  for (;;) {
    const candidate = path.resolve(dir, originRaw);
    try {
      await fsp.lstat(path.join(dir, ".git"));
      return (await statKind(candidate, "file")) ? candidate : undefined;
    } catch {
      if (!fallback && (await statKind(candidate, "file"))) {
        fallback = candidate;
      }
    }
    const parent = path.dirname(dir);
    if (parent === dir) return fallback;
    dir = parent;
  }
}

function resolveIncludeTargetPath(
  originFile: string,
  rawValue: string,
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
): string | undefined {
  if (!rawValue) return undefined;
  if (rawValue.startsWith("~")) {
    if (
      !rawValue.startsWith("~/") &&
      !(platform === "win32" && rawValue.startsWith("~\\"))
    ) {
      return undefined;
    }
    const getEnv = (name: string): string | undefined => {
      if (env[name]) return env[name];
      if (platform !== "win32") return undefined;
      for (const [k, v] of Object.entries(env)) {
        if (v && k.toUpperCase() === name) return v;
      }
      return undefined;
    };
    const drive = getEnv("HOMEDRIVE");
    const homePath = getEnv("HOMEPATH");
    const home =
      getEnv("HOME") ||
      (platform === "win32"
        ? getEnv("USERPROFILE") ||
          (drive && homePath ? `${drive}${homePath}` : undefined)
        : undefined);
    return home ? path.join(home, rawValue.slice(2)) : undefined;
  }
  return path.isAbsolute(rawValue)
    ? rawValue
    : path.resolve(path.dirname(originFile), rawValue);
}

async function validateRepoLocalIncludePaths(
  cwd: string,
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  timeout: number,
): Promise<
  { readonly ok: true } | { readonly ok: false; readonly reason: string }
> {
  const fail = (reason: string) => ({ ok: false as const, reason });
  let stdout: Buffer;
  try {
    ({ stdout } = await execGitConfigProbe(cwd, platform, env, timeout, [
      "--show-origin",
      "-z",
      "--get-regexp",
      "^include\\.path$",
    ]));
  } catch (error) {
    const detail = rawExecDetail(
      error as ExecFileErrorShape | undefined,
      "include.path probe failed",
    );
    return fail(`Git config local include.path probe failed closed: ${detail}`);
  }

  const decoded = decodeProbeEntries(stdout);
  if (!decoded.ok) return decoded;
  if (decoded.entries.length === 0 || decoded.entries.length % 3 !== 0) {
    return fail("Git config include.path probe returned malformed output.");
  }

  let checkedLocal = 0;
  for (let i = 0; i < decoded.entries.length; i += 3) {
    const scope = decoded.entries[i]!.toLowerCase();
    const origin = decoded.entries[i + 1]!;
    const keyVal = decoded.entries[i + 2]!;
    if (!KNOWN_GIT_CONFIG_SCOPES.has(scope)) {
      return fail(`Git config include.path probe unexpected scope: ${scope}.`);
    }
    if (!REPO_LOCAL_CONFIG_SCOPES.has(scope)) continue;
    if (++checkedLocal > MAX_DYNAMIC_GIT_DRIVERS) {
      return fail(
        `Refusing to run Git: repository exceeds ${MAX_DYNAMIC_GIT_DRIVERS} local include.path entries.`,
      );
    }
    const nl = keyVal.indexOf("\n");
    if (nl <= 0 || keyVal.slice(0, nl).toLowerCase() !== "include.path") {
      return fail("Git config include.path probe returned malformed entry.");
    }
    const originFile = origin.startsWith("file:")
      ? await resolveConfigOriginFile(cwd, origin.slice("file:".length))
      : undefined;
    const target = originFile
      ? resolveIncludeTargetPath(
          originFile,
          keyVal.slice(nl + 1),
          platform,
          env,
        )
      : undefined;
    if (!target) {
      return fail("Refusing to run Git: local include.path target invalid.");
    }
    try {
      const st = await fsp.lstat(target);
      if (st.isSymbolicLink() || !st.isFile()) {
        return fail("Refusing to run Git: local include.path must be a file.");
      }
      await fsp.access(target, fsConstants.R_OK);
    } catch {
      return fail(
        "Refusing to run Git: local include.path missing/unreadable.",
      );
    }
  }
  return checkedLocal > 0
    ? { ok: true }
    : fail("Refusing to run Git: local include.path missing on validation.");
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
  session?: GitHardeningSession,
): Promise<DynamicGitConfigResult> {
  if (await hasBrokenGitDirFile(cwd)) {
    return {
      ok: false,
      reason: "Git config probe skipped: .git pointer targets missing gitdir.",
      invalidGitDir: true,
    };
  }
  if (session) session.probeSpawns += 1;
  try {
    const { stdout } = await execGitConfigProbe(cwd, platform, env, timeout, [
      "--name-only",
      "-z",
      "--get-regexp",
      DANGEROUS_CONFIG_PROBE_REGEX,
    ]);
    const parsed = parseScopedDangerousGitConfigInternal(stdout);
    if (!parsed.result.ok) return parsed.result;
    if (parsed.hasRepoLocalIncludePath) {
      const checked = await validateRepoLocalIncludePaths(
        cwd,
        platform,
        env,
        timeout,
      );
      if (!checked.ok) return checked;
    }
    return parsed.result;
  } catch (error) {
    const err = error as ExecFileErrorShape | undefined;
    const cleanEmpty =
      err?.killed !== true &&
      !err?.signal &&
      rawByteLength(err?.stdout) === 0 &&
      rawTextTrimmed(err?.stderr).length === 0;
    // Exit 1 with empty output means no keys matched; spawn ENOENT on existing cwd means git missing.
    if (cleanEmpty && err?.code === 1) return { ok: true, args: [], pairs: [] };
    if (cleanEmpty && err?.code === "ENOENT" && (await statKind(cwd, "dir"))) {
      return { ok: true, args: [], pairs: [], gitUnavailable: true };
    }
    return {
      ok: false,
      reason: `Git config safety probe failed closed: ${rawExecDetail(err, "unknown probe error")}`,
    };
  }
}

/** Runs bounded read-only `git config` probe and builds neutralizing `-c` overrides. */
export async function probeDynamicGitConfigOverrides(
  cwd: string,
  options?: GitConfigProbeOptions,
): Promise<DynamicGitConfigResult> {
  const platform = options?.platform ?? process.platform;
  const env = options?.exactEnv ?? hardenedGitEnv(options?.env);
  const timeout = options?.timeoutMs ?? GIT_CONFIG_PROBE_TIMEOUT_MS;
  const session = options?.probeSession;

  if (!session) return runDynamicGitConfigProbe(cwd, platform, env, timeout);

  const key = probeSessionCacheKey(cwd, platform, env, timeout);
  const cached = session.asyncProbes.get(key);
  if (cached) return cached;

  const pending = runDynamicGitConfigProbe(
    cwd,
    platform,
    env,
    timeout,
    session,
  );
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

export interface HardenedGitBaseOptions {
  readonly timeoutMs: number;
  readonly platform?: NodeJS.Platform;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly probeSession?: GitHardeningSession;
}

export async function runHardenedGitWithStderr(
  cwd: string,
  args: readonly string[],
  options: HardenedGitBaseOptions & {
    readonly maxBuffer: number;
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
  if (prefix.gitUnavailable) return { ok: false, stderr: "spawn git ENOENT" };

  const extraArgs: string[] = [];
  if (options.extraProbeDir && (await statKind(options.extraProbeDir, "dir"))) {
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
    const { stdout } = await execFileAsync(
      "git",
      [...prefix.args, ...extraArgs, ...args],
      {
        cwd,
        timeout: options.timeoutMs,
        maxBuffer: options.maxBuffer,
        encoding: "utf8",
        env: hardenedGitEnv(options.env),
        windowsHide: true,
      },
    );
    return { ok: true, stdout };
  } catch (error) {
    return {
      ok: false,
      stderr: rawExecDetail(
        error as ExecFileErrorShape | undefined,
        error instanceof Error ? error.message : String(error),
      ),
    };
  }
}

export async function runHardenedGit(
  cwd: string,
  args: readonly string[],
  options: HardenedGitBaseOptions & { readonly maxBuffer: number },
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
  options: HardenedGitBaseOptions & { readonly maxCaptureBytes: number },
): Promise<HardenedGitBoundedResult> {
  const prefix = await resolveHardenedGitPrefixArgs(cwd, {
    platform: options.platform,
    env: options.env,
    probeSession: options.probeSession,
  });
  if (!prefix.ok) {
    return prefix.invalidGitDir
      ? { ok: false }
      : { ok: false, blocked: true, reason: prefix.reason };
  }
  if (prefix.gitUnavailable) return { ok: false };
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
    const safeKill = (sig: NodeJS.Signals): void => {
      try {
        child.kill(sig);
      } catch {
        // Ignore already-exited child.
      }
    };
    const finish = (result: HardenedGitBoundedResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutTimer);
      if (killTimer) clearTimeout(killTimer);
      resolve(result);
    };
    const terminateChild = (): void => {
      safeKill("SIGTERM");
      killTimer = setTimeout(() => safeKill("SIGKILL"), 250);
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
      finish(
        capped || code === 0
          ? {
              ok: true,
              stdout: Buffer.concat(chunks, collected).toString("utf8"),
              capped,
            }
          : { ok: false },
      );
    });
  });
}
