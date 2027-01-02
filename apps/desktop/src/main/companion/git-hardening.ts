import { execFile, spawn } from "node:child_process";
import { constants as fsConstants } from "node:fs";
import * as fsp from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

import {
  isPathWithinRoot,
  normalizePlatformPath,
} from "../local-models-storage.js";
import type { DiscoveredRepoBoundary } from "./git-hardening-gitdir.js";
import {
  decodeProbeEntries,
  isRegisteredLinkedWorktreeSync,
  probeSessionCacheKey,
  resolveConfigOriginFile,
  resolveVerifiedLinkedMainRoot,
  statKind,
  validateConfinedIncludeTarget,
  verifyConfinedLinkedWorktreeAdmin,
} from "./git-hardening-includes.js";
import {
  parseStrictGitDirPointerString,
  parseStrictSingleLinePointerBytes,
} from "./git-hardening-metadata.js";
import {
  resolvePointerPathNoLexicalCollapseAsync,
  runWithTrustedWorktreesBase,
} from "./git-hardening-pointer-resolve.js";
import {
  DANGEROUS_CONFIG_PROBE_REGEX,
  GIT_CONFIG_PROBE_MAX_BUFFER,
  GIT_CONFIG_PROBE_TIMEOUT_MS,
  HARDENED_GIT_PREFIX_ARGS,
  KNOWN_GIT_CONFIG_SCOPES,
  MAX_DYNAMIC_GIT_DRIVER_NAME_BYTES,
  MAX_DYNAMIC_GIT_DRIVERS,
  MAX_DYNAMIC_GIT_OVERRIDE_BYTES,
  PROBE_STATIC_CONFIG_OVERRIDES,
  REPO_LOCAL_CONFIG_SCOPES,
  UNSAFE_DRIVER_SUBSECTION_RE,
  UNTRUSTED_GIT_CONFIG_REJECTED_MESSAGE,
  VALIDATED_GIT_EXTENSION_VALUE_KEYS,
  gitDevNullPath,
  hardenedGitEnv,
  hardenedGitPrefixArgs,
  isAllowedGitExtensionKey,
  staticHardenedGitConfigPairs,
  validateScopedGitExtensionValues,
  type DynamicGitConfigResult,
  type GitConfigPair,
} from "./git-hardening-policy.js";
import {
  validateRepoDotGitBoundary as validateRepoDotGitBoundaryRaw,
  validateRepoLocalCoreWorktree,
  verifyConfinedGitTopLevel as verifyConfinedGitTopLevelRaw,
  verifyConfinedWorktreeMainRoot as verifyConfinedWorktreeMainRootRaw,
  type DotGitBoundaryValidationResult,
} from "./git-hardening-worktree.js";
import {
  isHardlinkedRegularFile,
  isValidPreOpenRegularFileIdentity,
  readConfinedRegularFileAsync,
} from "./workspace-path-guard.js";

export {
  GIT_CONFIG_PROBE_MAX_BUFFER,
  GIT_CONFIG_PROBE_TIMEOUT_MS,
  HARDENED_GIT_PREFIX_ARGS,
  MAX_DYNAMIC_GIT_DRIVER_NAME_BYTES,
  MAX_DYNAMIC_GIT_DRIVERS,
  MAX_DYNAMIC_GIT_OVERRIDE_BYTES,
  UNTRUSTED_GIT_CONFIG_REJECTED_MESSAGE,
  gitDevNullPath,
  hardenedGitEnv,
  hardenedGitPrefixArgs,
  isRegisteredLinkedWorktreeSync,
  staticHardenedGitConfigPairs,
  verifyConfinedLinkedWorktreeAdmin,
  type DotGitBoundaryValidationResult,
  type DynamicGitConfigResult,
  type GitConfigPair,
};

export interface RepoDotGitBoundaryOptions {
  readonly trustedWorktreesBase?: string;
}

export function validateRepoDotGitBoundary(
  cwd: string,
  platform: NodeJS.Platform = process.platform,
  options?: RepoDotGitBoundaryOptions,
): Promise<DotGitBoundaryValidationResult> {
  return runWithTrustedWorktreesBase(options?.trustedWorktreesBase, () =>
    validateRepoDotGitBoundaryRaw(cwd, platform),
  );
}

export function verifyConfinedGitTopLevel(
  candidateReal: string,
  topReal: string,
  platform: NodeJS.Platform = process.platform,
  options?: RepoDotGitBoundaryOptions,
): Promise<string | undefined> {
  return runWithTrustedWorktreesBase(options?.trustedWorktreesBase, () =>
    verifyConfinedGitTopLevelRaw(candidateReal, topReal, platform),
  );
}

export function verifyConfinedWorktreeMainRoot(
  candidateReal: string,
  topReal: string,
  mainCandidateReal?: string,
  platform: NodeJS.Platform = process.platform,
  options?: RepoDotGitBoundaryOptions,
): Promise<string | undefined> {
  return runWithTrustedWorktreesBase(options?.trustedWorktreesBase, () =>
    verifyConfinedWorktreeMainRootRaw(
      candidateReal,
      topReal,
      mainCandidateReal,
      platform,
    ),
  );
}

const execFileAsync = promisify(execFile);
const MAX_GITDIR_FILE_BYTES = 4096;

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
  readonly trustedWorktreesBase?: string;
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
  readonly hasRepoLocalCoreWorktree: boolean;
  readonly hasRepoLocalValidatedExtension: boolean;
}

function parseScopedDangerousGitConfigInternal(
  rawStdout: Buffer | string,
): ScopedProbeParseOutcome {
  const fail = (reason: string): ScopedProbeParseOutcome => ({
    result: { ok: false, reason },
    hasRepoLocalIncludePath: false,
    hasRepoLocalCoreWorktree: false,
    hasRepoLocalValidatedExtension: false,
  });
  const decoded = decodeProbeEntries(rawStdout);
  if (!decoded.ok) return { ...fail(""), result: decoded };
  if (decoded.entries.length % 2 !== 0) {
    return fail("Git config safety probe returned malformed scoped output.");
  }

  const keys: string[] = [];
  let neutralizeAttributesFile = false;
  let hasRepoLocalIncludePath = false;
  let hasRepoLocalCoreWorktree = false;
  let hasRepoLocalValidatedExtension = false;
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
      if (
        lowerKey.startsWith("includeif.") ||
        !isAllowedGitExtensionKey(lowerKey)
      ) {
        return fail(UNTRUSTED_GIT_CONFIG_REJECTED_MESSAGE);
      }
      if (lowerKey === "core.attributesfile") neutralizeAttributesFile = true;
      else if (lowerKey === "include.path") hasRepoLocalIncludePath = true;
      else if (lowerKey === "core.worktree") hasRepoLocalCoreWorktree = true;
      else if (VALIDATED_GIT_EXTENSION_VALUE_KEYS.has(lowerKey)) {
        hasRepoLocalValidatedExtension = true;
      }
    }
    keys.push(key);
  }

  return {
    result: collectDangerousDriverOverrides(keys, { neutralizeAttributesFile }),
    hasRepoLocalIncludePath,
    hasRepoLocalCoreWorktree,
    hasRepoLocalValidatedExtension,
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
  const sets = {
    filter: new Set<string>(),
    hook: new Set<string>(),
    diff: new Set<string>(),
    merge: new Set<string>(),
    protocol: new Set<string>(),
    promisor: new Set<string>(),
    vcs: new Set<string>(),
    subIgnore: new Set<string>(),
    alias: new Set<string>(),
  };
  const fail = (reason: string): DynamicGitConfigResult => ({
    ok: false,
    reason,
  });
  const addName = (
    target: Set<string>,
    name: string,
    label: string,
  ): DynamicGitConfigResult | undefined => {
    if (UNSAFE_DRIVER_SUBSECTION_RE.test(name)) {
      return fail(
        `Refusing to run Git on repository with un-neutralizable ${label} driver name.`,
      );
    }
    if (Buffer.byteLength(name, "utf8") > MAX_DYNAMIC_GIT_DRIVER_NAME_BYTES) {
      return fail(
        `Refusing to run Git on repository with oversized ${label} driver name.`,
      );
    }
    target.add(name);
    let total = 0;
    for (const s of Object.values(sets)) total += s.size;
    if (total > MAX_DYNAMIC_GIT_DRIVERS) {
      return fail(
        `Refusing to run Git on repository exceeding ${MAX_DYNAMIC_GIT_DRIVERS} dynamic config drivers.`,
      );
    }
    return undefined;
  };

  for (const entry of entries) {
    const firstDot = entry.indexOf(".");
    const lastDot = entry.lastIndexOf(".");
    if (firstDot <= 0) continue;
    const section = entry.slice(0, firstDot).toLowerCase();
    if (lastDot === firstDot) {
      const varName = entry.slice(firstDot + 1).toLowerCase();
      if (section === "alias" && varName.startsWith("remote-")) {
        const err = addName(sets.alias, varName, "alias");
        if (err) return err;
      }
      continue;
    }

    const subsection = entry.slice(firstDot + 1, lastDot);
    const key = entry.slice(lastDot + 1).toLowerCase();
    let target: Set<string> | undefined;
    if (section === "filter") target = sets.filter;
    else if (section === "hook") target = sets.hook;
    else if (section === "diff" && (key === "command" || key === "textconv")) {
      target = sets.diff;
    } else if (section === "merge" && key === "driver") target = sets.merge;
    else if (section === "protocol" && key === "allow") target = sets.protocol;
    else if (section === "remote" && key === "promisor") target = sets.promisor;
    else if (section === "remote" && key === "vcs") target = sets.vcs;
    else if (section === "submodule" && key === "ignore") {
      target = sets.subIgnore;
    }
    if (!target) continue;
    const err = addName(target, subsection, section);
    if (err) return err;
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

  for (const n of sets.filter) {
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
  for (const n of sets.hook) {
    if (
      !pushAll([
        [`hook.${n}.command`, ""],
        [`hook.${n}.event`, ""],
      ])
    ) {
      return budgetErr;
    }
  }
  for (const n of sets.diff) {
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
  const singleOverrides: readonly [
    Set<string>,
    (n: string) => GitConfigPair,
  ][] = [
    [sets.merge, (n) => [`merge.${n}.driver`, ""]],
    [sets.protocol, (n) => [`protocol.${n}.allow`, "never"]],
    [sets.promisor, (n) => [`remote.${n}.promisor`, "false"]],
    [sets.vcs, (n) => [`remote.${n}.vcs`, ""]],
    [sets.subIgnore, (n) => [`submodule.${n}.ignore`, "all"]],
    [sets.alias, (n) => [`alias.${n}`, ""]],
  ];
  for (const [set, toPair] of singleOverrides) {
    for (const n of set) {
      const [k, v] = toPair(n);
      if (!pushPair(k, v)) return budgetErr;
    }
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

/** Pure-FS check: true iff `cwd/.git` is a single-link regular gitdir pointer whose target dir is missing. */
export async function hasBrokenGitDirFile(cwd: string): Promise<boolean> {
  try {
    const dotGit = path.join(cwd, ".git");
    const lst = await fsp.lstat(dotGit, { bigint: true });
    if (
      lst.isSymbolicLink() ||
      !lst.isFile() ||
      lst.nlink !== 1n ||
      lst.size <= 0n ||
      lst.size > BigInt(MAX_GITDIR_FILE_BYTES)
    ) {
      return false;
    }
    const readRes = await readConfinedRegularFileAsync(
      dotGit,
      MAX_GITDIR_FILE_BYTES,
    );
    if (!readRes.ok || readRes.sizeBytes > MAX_GITDIR_FILE_BYTES) {
      return false;
    }
    const line = parseStrictSingleLinePointerBytes(readRes.bytes);
    if (line === undefined || !line.startsWith("gitdir:")) return false;
    const target = parseStrictGitDirPointerString(line);
    if (target === undefined) return false;
    const cwdReal = normalizePlatformPath(
      await fsp.realpath(cwd),
      process.platform,
    );
    const resolved = await resolvePointerPathNoLexicalCollapseAsync(
      cwdReal,
      target,
      process.platform,
    );
    if (!resolved.ok) {
      return resolved.kind === "not_found" && !resolved.traversedNonRootSymlink;
    }
    return !(await statKind(resolved.resolvedReal, "dir"));
  } catch {
    return false;
  }
}

async function validateRepoLocalIncludePaths(
  cwd: string,
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  timeout: number,
  boundary: DiscoveredRepoBoundary,
): Promise<
  { readonly ok: true } | { readonly ok: false; readonly reason: string }
> {
  const reject = () => ({
    ok: false as const,
    reason: UNTRUSTED_GIT_CONFIG_REJECTED_MESSAGE,
  });
  if (boundary.kind !== "worktree" && boundary.kind !== "standalone") {
    return reject();
  }
  const linkedMainRoot =
    boundary.kind === "worktree"
      ? resolveVerifiedLinkedMainRoot(
          boundary.commonDirReal,
          boundary.isVerifiedLinkedWorktree,
          platform,
        )
      : undefined;
  const allowedRoots = [
    ...(boundary.kind === "worktree" ? [boundary.repoRootReal] : []),
    ...(linkedMainRoot ? [linkedMainRoot] : []),
    boundary.gitDirReal,
    boundary.commonDirReal,
  ];
  let stdout: Buffer;
  try {
    ({ stdout } = await execGitConfigProbe(cwd, platform, env, timeout, [
      "--show-origin",
      "-z",
      "--get-regexp",
      "^include\\.path$",
    ]));
  } catch {
    return reject();
  }
  const decoded = decodeProbeEntries(stdout);
  if (
    !decoded.ok ||
    decoded.entries.length === 0 ||
    decoded.entries.length % 3 !== 0
  ) {
    return reject();
  }
  let checkedLocal = 0;
  for (let i = 0; i < decoded.entries.length; i += 3) {
    const scope = decoded.entries[i]!.toLowerCase();
    const origin = decoded.entries[i + 1]!;
    const keyVal = decoded.entries[i + 2]!;
    if (!KNOWN_GIT_CONFIG_SCOPES.has(scope)) return reject();
    if (!REPO_LOCAL_CONFIG_SCOPES.has(scope)) continue;
    if (++checkedLocal > MAX_DYNAMIC_GIT_DRIVERS) return reject();
    const nl = keyVal.indexOf("\n");
    if (nl <= 0 || keyVal.slice(0, nl).toLowerCase() !== "include.path") {
      return reject();
    }
    const originFile = origin.startsWith("file:")
      ? await resolveConfigOriginFile(cwd, origin.slice("file:".length))
      : undefined;
    if (!originFile) return reject();
    let originReal: string;
    try {
      const originLst = await fsp.lstat(originFile, { bigint: true });
      if (
        originLst.isSymbolicLink() ||
        isHardlinkedRegularFile(originLst) ||
        !isValidPreOpenRegularFileIdentity(originLst)
      ) {
        return reject();
      }
      await fsp.access(originFile, fsConstants.R_OK);
      originReal = normalizePlatformPath(
        await fsp.realpath(originFile),
        platform,
      );
    } catch {
      return reject();
    }
    if (
      !allowedRoots.some((root) => isPathWithinRoot(root, originReal, platform))
    ) {
      return reject();
    }
    const checked = await validateConfinedIncludeTarget(
      originReal,
      keyVal.slice(nl + 1),
      allowedRoots,
      platform,
    );
    if (!checked.ok) return reject();
  }
  return checkedLocal > 0 ? { ok: true } : reject();
}

async function runDynamicGitConfigProbe(
  cwd: string,
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  timeout: number,
  session?: GitHardeningSession,
  trustedWorktreesBase?: string,
): Promise<DynamicGitConfigResult> {
  if (await hasBrokenGitDirFile(cwd)) {
    return {
      ok: false,
      reason: "Git config probe skipped: .git pointer targets missing gitdir.",
      invalidGitDir: true,
    };
  }
  const boundary = await validateRepoDotGitBoundary(cwd, platform, {
    trustedWorktreesBase,
  });
  if (!boundary.ok) return boundary;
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
    if (parsed.hasRepoLocalValidatedExtension) {
      const extOut = await execGitConfigProbe(cwd, platform, env, timeout, [
        "-z",
        "--get-regexp",
        "^extensions\\.(refstorage|objectformat|partialclone)$",
      ]).then(
        (res) => decodeProbeEntries(res.stdout),
        () => undefined,
      );
      const checked = extOut?.ok
        ? validateScopedGitExtensionValues(extOut.entries)
        : { ok: false as const, reason: UNTRUSTED_GIT_CONFIG_REJECTED_MESSAGE };
      if (!checked.ok) return checked;
    }
    if (parsed.hasRepoLocalIncludePath) {
      const checked = await validateRepoLocalIncludePaths(
        cwd,
        platform,
        env,
        timeout,
        boundary.boundary,
      );
      if (!checked.ok) return checked;
    }
    if (parsed.hasRepoLocalCoreWorktree) {
      const checked = await validateRepoLocalCoreWorktree({
        cwd,
        platform,
        env,
        timeout,
        execConfigProbe: execGitConfigProbe,
        decodeProbeEntries,
        resolveOriginFile: resolveConfigOriginFile,
        formatExecDetail: (error, fallback) =>
          rawExecDetail(error as ExecFileErrorShape | undefined, fallback),
      });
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
      reason: UNTRUSTED_GIT_CONFIG_REJECTED_MESSAGE,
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
  const trustedBase = options?.trustedWorktreesBase;
  const runProbe = () =>
    runDynamicGitConfigProbe(cwd, platform, env, timeout, session, trustedBase);
  if (!session) return runProbe();

  const baseKey = probeSessionCacheKey(cwd, platform, env, timeout);
  const exactKey = trustedBase ? `${baseKey}\0${trustedBase}` : baseKey;
  const cached = session.asyncProbes.get(exactKey);
  if (cached) return cached;

  // A prior probe with no trustedWorktreesBase is strictly more restrictive:
  // if it already succeeded, reuse its overrides without a second git spawn.
  const stricterCached = trustedBase
    ? session.asyncProbes.get(baseKey)
    : undefined;
  const pending = stricterCached
    ? stricterCached.then((res) => (res.ok ? res : runProbe()))
    : runProbe();
  session.asyncProbes.set(exactKey, pending);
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
  env.GIT_PAGER = "cat";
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
  readonly trustedWorktreesBase?: string;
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
    trustedWorktreesBase: options.trustedWorktreesBase,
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
    trustedWorktreesBase: options.trustedWorktreesBase,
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
